package protocol

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

const (
	DirectProtocolVersion       uint8 = 1
	DirectDataChannelLabel            = "code-mirror-direct-v1"
	DirectOfferPath                   = "/internal/direct/offer"
	DirectClosePath                   = "/internal/direct/close"
	DirectRenewPath                   = "/internal/direct/renew"
	DirectFallbackHeader              = "X-Code-Mirror-Direct-Fallback"
	RealtimeSnapshotHeader            = "X-Code-Mirror-Realtime-Snapshot"
	OpencodeEventEpochHeader          = "X-Code-Mirror-Event-Epoch"
	OpencodeEventSequenceHeader       = "X-Code-Mirror-Event-Sequence"
	MaxDirectFramePayload             = 16 << 10
	DirectFrameHeaderSize             = 20
	// A direct lease is long-lived because the Browser keeps one connection per
	// device for the whole console session and renews it while in use. Cloud
	// re-decides on every renewal, so lease length is not the revocation
	// deadline; see ADR-0094.
	DefaultDirectLeaseDuration = 30 * time.Minute
	MaxDirectLeaseDuration     = 12 * time.Hour
)

// PiCodingAgentPath is the single Pi backend action route. Pi requests carry a
// typed operation union instead of a REST path.
const PiCodingAgentPath = "/cm/coding-agent"

const (
	directFrameFlagFinal uint8 = 1 << iota
)

type DirectAccessScope struct {
	FullDevice bool      `json:"fullDevice"`
	ReadOnly   bool      `json:"readOnly"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

func (s DirectAccessScope) Expired(now time.Time) bool {
	return s.ExpiresAt.IsZero() || !s.ExpiresAt.After(now)
}

// Validate rejects a scope that does not cover the whole device or that has
// already expired. ReadOnly selects the authorized level: a read-only scope
// admits reads only, and a writable scope admits the relay allowlist. Cloud
// issues a writable scope only for device-level operator access, so the Agent
// trusts the level but still enforces it per request.
func (s DirectAccessScope) Validate(now time.Time) error {
	if !s.FullDevice {
		return errors.New("direct access scope must cover the full device")
	}
	if s.Expired(now) {
		return errors.New("direct access scope is expired")
	}
	return nil
}

// WritesAllowed reports whether the scope authorizes non-read requests.
func (s DirectAccessScope) WritesAllowed() bool {
	return !s.ReadOnly
}

type DirectOfferRequest struct {
	DeviceID string            `json:"deviceId"`
	LeaseID  string            `json:"leaseId"`
	Scope    DirectAccessScope `json:"scope"`
	OfferSDP string            `json:"offerSdp"`
	STUNURLs []string          `json:"stunUrls,omitempty"`
}

type DirectOfferResponse struct {
	LeaseID   string    `json:"leaseId"`
	AnswerSDP string    `json:"answerSdp"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type DirectCloseRequest struct {
	LeaseID string `json:"leaseId"`
	Reason  string `json:"reason,omitempty"`
}

// DirectRenewRequest extends an existing lease. Cloud re-authorizes the session,
// the device access, and the role before it extends the expiry, then forwards
// the same expiry to the Agent so both peers keep one lease deadline.
//
// A Browser request carries only LeaseID. A Cloud to Agent request adds
// ExpiresAt, and the Agent only ever moves a deadline later.
type DirectRenewRequest struct {
	LeaseID   string    `json:"leaseId"`
	ExpiresAt time.Time `json:"expiresAt,omitempty"`
}

type DirectRenewResponse struct {
	LeaseID   string    `json:"leaseId"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type DirectControlType string

const (
	DirectControlRequest     DirectControlType = "request"
	DirectControlCancel      DirectControlType = "cancel"
	DirectControlSubscribe   DirectControlType = "subscribe"
	DirectControlUnsubscribe DirectControlType = "unsubscribe"
	DirectControlPing        DirectControlType = "ping"
	DirectControlPong        DirectControlType = "pong"
	DirectControlReady       DirectControlType = "ready"
	DirectControlError       DirectControlType = "error"
)

// DirectControlMessage is the JSON control-plane equivalent of the relevant Envelope fields.
type DirectControlMessage struct {
	Type           DirectControlType `json:"type"`
	ID             uint64            `json:"id"`
	Target         RouteTarget       `json:"target,omitempty"`
	Method         string            `json:"method,omitempty"`
	Path           string            `json:"path,omitempty"`
	Query          string            `json:"query,omitempty"`
	ProjectID      string            `json:"projectId,omitempty"`
	ProjectPath    string            `json:"projectPath,omitempty"`
	SubscriptionID string            `json:"subscriptionId,omitempty"`
	Event          string            `json:"event,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Status         int               `json:"status,omitempty"`
	OK             bool              `json:"ok,omitempty"`
	Error          string            `json:"error,omitempty"`
	TimeoutMS      int64             `json:"timeoutMs,omitempty"`
}

type DirectFrameKind uint8

const (
	DirectFrameResponse DirectFrameKind = 1
	DirectFrameEvent    DirectFrameKind = 2
)

type DirectFrameHeader struct {
	Version             uint8
	Kind                DirectFrameKind
	Final               bool
	StreamID            uint64
	ChunkIndex          uint32
	TotalCompressedSize uint32
}

func (h DirectFrameHeader) Validate() error {
	if h.Version != DirectProtocolVersion {
		return fmt.Errorf("unsupported direct frame version %d", h.Version)
	}
	if h.Kind != DirectFrameResponse && h.Kind != DirectFrameEvent {
		return fmt.Errorf("invalid direct frame kind %d", h.Kind)
	}
	if h.StreamID == 0 {
		return errors.New("direct frame stream ID is required")
	}
	if h.TotalCompressedSize == 0 || uint64(h.TotalCompressedSize) > uint64(MaxSerializedEnvelope) {
		return errors.New("invalid direct frame total compressed size")
	}
	return nil
}

func (h DirectFrameHeader) MarshalBinary() ([]byte, error) {
	if err := h.Validate(); err != nil {
		return nil, err
	}
	data := make([]byte, DirectFrameHeaderSize)
	data[0] = h.Version
	data[1] = byte(h.Kind)
	if h.Final {
		data[2] = directFrameFlagFinal
	}
	binary.BigEndian.PutUint64(data[4:12], h.StreamID)
	binary.BigEndian.PutUint32(data[12:16], h.ChunkIndex)
	binary.BigEndian.PutUint32(data[16:20], h.TotalCompressedSize)
	return data, nil
}

func ParseDirectFrameHeader(data []byte) (DirectFrameHeader, error) {
	if len(data) != DirectFrameHeaderSize {
		return DirectFrameHeader{}, fmt.Errorf("direct frame header must be %d bytes", DirectFrameHeaderSize)
	}
	if data[3] != 0 || data[2]&^directFrameFlagFinal != 0 {
		return DirectFrameHeader{}, errors.New("invalid direct frame reserved bits")
	}
	header := DirectFrameHeader{
		Version:             data[0],
		Kind:                DirectFrameKind(data[1]),
		Final:               data[2]&directFrameFlagFinal != 0,
		StreamID:            binary.BigEndian.Uint64(data[4:12]),
		ChunkIndex:          binary.BigEndian.Uint32(data[12:16]),
		TotalCompressedSize: binary.BigEndian.Uint32(data[16:20]),
	}
	if err := header.Validate(); err != nil {
		return DirectFrameHeader{}, err
	}
	return header, nil
}

func MarshalDirectFrame(header DirectFrameHeader, payload []byte) ([]byte, error) {
	if len(payload) == 0 || len(payload) > MaxDirectFramePayload || uint64(len(payload)) > uint64(header.TotalCompressedSize) {
		return nil, errors.New("invalid direct frame payload size")
	}
	encodedHeader, err := header.MarshalBinary()
	if err != nil {
		return nil, err
	}
	return append(encodedHeader, payload...), nil
}

func ParseDirectFrame(data []byte) (DirectFrameHeader, []byte, error) {
	if len(data) <= DirectFrameHeaderSize {
		return DirectFrameHeader{}, nil, errors.New("direct frame payload is required")
	}
	header, err := ParseDirectFrameHeader(data[:DirectFrameHeaderSize])
	if err != nil {
		return DirectFrameHeader{}, nil, err
	}
	payload := data[DirectFrameHeaderSize:]
	if len(payload) > MaxDirectFramePayload || uint64(len(payload)) > uint64(header.TotalCompressedSize) {
		return DirectFrameHeader{}, nil, errors.New("invalid direct frame payload size")
	}
	return header, payload, nil
}

func ValidateSTUNURLs(urls []string) error {
	for _, value := range urls {
		parsed, err := url.ParseRequestURI(value)
		// A "stun:host@..." value parses into Opaque, so parsed.User stays nil.
		// Reject "@" outright to keep credentials out of client ICE configuration.
		if err != nil || (parsed.Scheme != "stun" && parsed.Scheme != "stuns") || (parsed.Host == "" && parsed.Opaque == "") || parsed.User != nil || strings.Contains(value, "@") {
			return fmt.Errorf("invalid STUN URL %q", value)
		}
	}
	return nil
}

// MaxDirectSTUNURLs bounds the administrator-configured STUN server list. ICE
// queries every configured server, so a longer list only delays gathering.
const MaxDirectSTUNURLs = 8

// ValidateDirectSTUNURLs accepts a bounded, de-duplicated STUN-only server
// list. An empty list is valid: it means the peers gather host candidates only,
// and the admin API uses it as the "direct transport disabled" switch. TURN
// URLs stay rejected because the direct data plane has no relay fallback
// (ADR-0025), and credentials stay rejected because Cloud delivers this list to
// both peers as public ICE configuration.
func ValidateDirectSTUNURLs(urls []string) error {
	if len(urls) > MaxDirectSTUNURLs {
		return fmt.Errorf("at most %d STUN URLs are allowed", MaxDirectSTUNURLs)
	}
	seen := make(map[string]struct{}, len(urls))
	for _, value := range urls {
		if strings.TrimSpace(value) != value {
			return fmt.Errorf("invalid STUN URL %q", value)
		}
		if err := ValidateSTUNURLs([]string{value}); err != nil {
			return err
		}
		key := strings.ToLower(value)
		if _, ok := seen[key]; ok {
			return fmt.Errorf("duplicate STUN URL %q", value)
		}
		seen[key] = struct{}{}
	}
	return nil
}

// ValidateDirectSDP accepts only a WebRTC data-channel offer and rejects TURN
// relay candidates before Pion allocates a peer connection.
func ValidateDirectSDP(sdp string) error {
	version := false
	mediaSections := 0
	application := false
	sctp := false
	inApplication := false
	for _, raw := range strings.Split(sdp, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(raw, "\r"))
		if line == "" {
			continue
		}
		if strings.EqualFold(line, "v=0") {
			version = true
		}
		fields := strings.Fields(line)
		if len(fields) > 0 && strings.HasPrefix(strings.ToLower(fields[0]), "m=") {
			mediaSections++
			inApplication = false
			if len(fields) < 3 || !strings.EqualFold(fields[0], "m=application") || fields[1] == "0" || !strings.Contains(strings.ToUpper(fields[2]), "DTLS/SCTP") {
				return errors.New("direct SDP must contain exactly one application DTLS/SCTP section")
			}
			application = true
			inApplication = true
			continue
		}

		attribute := line
		if len(attribute) >= 2 && strings.EqualFold(attribute[:2], "a=") {
			attribute = strings.TrimSpace(attribute[2:])
			attributeFields := strings.Fields(attribute)
			if len(attributeFields) > 0 && strings.HasPrefix(strings.ToLower(attributeFields[0]), "candidate:") {
				if !inApplication {
					return errors.New("direct SDP candidate must be in the application section")
				}
				if err := validateDirectCandidate(attributeFields); err != nil {
					return err
				}
			}
			lower := strings.ToLower(attribute)
			if inApplication && lower == "inactive" {
				return errors.New("direct SDP application section must not be inactive")
			}
			if strings.HasPrefix(lower, "sctp-port:") || strings.HasPrefix(lower, "sctpmap:") {
				if !inApplication {
					return errors.New("direct SDP SCTP attribute must be in the application section")
				}
				sctp = true
			}
		}
	}
	if !version {
		return errors.New("direct SDP must contain v=0")
	}
	if mediaSections != 1 || !application || !sctp {
		return errors.New("direct SDP must contain exactly one application DTLS/SCTP section with SCTP")
	}
	return nil
}

func validateDirectCandidate(fields []string) error {
	if len(fields) < 8 || len(fields[0]) == len("candidate:") || !strings.EqualFold(fields[6], "typ") {
		return errors.New("direct SDP contains a malformed candidate")
	}
	switch strings.ToLower(fields[7]) {
	case "host", "srflx", "prflx":
		return nil
	case "relay":
		return errors.New("direct SDP contains a relay candidate")
	default:
		return errors.New("direct SDP contains an unknown candidate type")
	}
}
