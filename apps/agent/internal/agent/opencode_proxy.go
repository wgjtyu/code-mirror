package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	maxPagedUpstreamScan      = 128 << 20
	maxMessageSourceScan      = 4 << 30
	maxDecodedMessage         = 8 << 20
	sessionUpstreamScanLimit  = 1000 // message pagination safety window
	sharedRehydrateTimeout    = 85 * time.Second
	rehydrateCompletionMargin = 5 * time.Second
)

var errPagedScanLimit = errors.New("paged upstream scan limit exceeded")
var errInvalidSessionCatalog = errors.New("invalid session catalog")
var errSessionCatalogBodyLimit = errors.New("session catalog body limit exceeded")

// sessionCatalogBodyOverhead conservatively reserves room for the catalog JSON
// envelope (key names, array separators, revision string, truncation flag) and
// a safety margin on top of the incremental card bytes.
const sessionCatalogBodyOverhead = 512

type pagedLimitReader struct {
	r         io.Reader
	remaining int64
	checked   bool
}

func (r *pagedLimitReader) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		if r.checked {
			return 0, io.EOF
		}
		r.checked = true
		var probe [1]byte
		n, _ := r.r.Read(probe[:])
		if n > 0 {
			return 0, errPagedScanLimit
		}
		return 0, io.EOF
	}
	if int64(len(p)) > r.remaining {
		p = p[:r.remaining]
	}
	n, err := r.r.Read(p)
	r.remaining -= int64(n)
	return n, err
}

type OpencodeProxy struct {
	Manager             *OpencodeManager
	HTTPClient          *http.Client
	ResolveBaseURL      func(requestDirectory string) (string, error)
	AttachmentDir       string
	attachmentStoreInst *AttachmentStore
	attachmentBindMu    sync.Mutex
	attachmentBindings  map[string]persistedAttachmentBinding
	eventFanoutMu       sync.Mutex
	eventFanouts        map[string]*eventFanout
	MessageBlobs        *MessageBlobStore
	messageBlobOnce     sync.Once
	messageBlobInitErr  error
	rehydrateMu         sync.Mutex
	rehydrateInFlight   map[string]*rehydrateCall
	rehydrateNegative   map[string]time.Time
	rehydrateSlot       chan struct{}
	messagePageCache    *messagePageCache
	messagePageCacheMu  sync.Mutex
	titleMu             sync.Mutex
	titleInFlight       map[string]bool
	titleSuppressed     map[string]bool
	sessionDeleteGate   sessionDeleteGate
}
type rehydrateCall struct {
	done chan struct{}
	err  error
}

func (p *OpencodeProxy) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method == http.MethodGet && request.Path == "/cm/session-catalog" {
		return p.handleSessionCatalog(ctx, request)
	}
	if isMessageBlobNamespace(request.Path) {
		if request.Method != http.MethodGet {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
		}
		if _, ok := messageBlobPathParts(request.Path); !ok {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
		}
		if err := p.ensureMessageBlobStore(); err != nil {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
		}
		return p.handleMessageBlob(ctx, request)
	}
	if request.Path == "/cm/attachments" {
		return p.handleAttachmentUpload(ctx, request)
	}
	if request.Path == "/cm/attachments/read" {
		return p.handleAttachmentRead(ctx, request)
	}
	if request.Path == "/cm/attachments/download" {
		return p.handleAttachmentDownload(ctx, request)
	}
	if request.Method == http.MethodPost && isTitleRegenerationPath(request.Path) {
		return p.handleTitleRegeneration(ctx, request)
	}
	if request.Method == http.MethodPost && request.Path == "/cm/restart" {
		return p.handleRestart(ctx, request)
	}
	if !protocol.IsAllowedOpencodeRequest(request.Method, request.Path) {
		return protocol.Envelope{OK: false, Status: http.StatusForbidden, Error: "opencode request is not allowed"}, nil
	}
	if request.Method == http.MethodDelete {
		sessionID, ok := protocol.IsCanonicalSessionDeletePath(request.Path)
		if !ok {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid session delete path"}, nil
		}
		return p.handleSessionDelete(ctx, request, sessionID)
	}
	if request.Method == http.MethodGet && request.Path == "/project/current" {
		return p.handleCurrentProject(ctx, request)
	}
	if p.isRealtimeSnapshotRequest(request) {
		return p.handleRealtimeSnapshot(ctx, request)
	}
	return p.handle(ctx, request, true)
}

func (p *OpencodeProxy) isRealtimeSnapshotRequest(request protocol.Envelope) bool {
	if request.Method != http.MethodGet || messageSessionID(request.Path) == "" {
		return false
	}
	for name, value := range request.Headers {
		if strings.EqualFold(name, protocol.RealtimeSnapshotHeader) && strings.EqualFold(value, "true") {
			return true
		}
	}
	return false
}

func (p *OpencodeProxy) handleRealtimeSnapshot(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return protocol.Envelope{}, err
	}
	key, err := joinURL(baseURL, "/global/event", "")
	if err != nil {
		return protocol.Envelope{}, err
	}
	fanout := p.eventFanoutFor(key)
	fanout.barrier.Lock()
	defer fanout.barrier.Unlock()
	response, err := p.handle(ctx, request, true)
	if err != nil || !response.OK || response.Status < http.StatusOK || response.Status >= http.StatusMultipleChoices {
		return response, err
	}
	fanout.mu.Lock()
	epoch, sequence := fanout.eventEpoch, fanout.nextEventSequence
	fanout.mu.Unlock()
	if response.Headers == nil {
		response.Headers = map[string]string{}
	}
	response.Headers[protocol.OpencodeEventEpochHeader] = epoch
	response.Headers[protocol.OpencodeEventSequenceHeader] = strconv.FormatUint(sequence, 10)
	return response, nil
}

func (p *OpencodeProxy) handleSessionCatalog(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if strings.TrimSpace(request.ProjectPath) == "" {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is required"}, nil
	}
	if p.Manager != nil {
		if _, err := p.Manager.validateRequestDirectory(request.ProjectPath); err != nil {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is outside allowed workspace roots"}, nil
		}
	}
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return protocol.Envelope{}, err
	}
	query, err := p.directoryQuery("/session", "", request.ProjectPath)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: err.Error()}, nil
	}
	values, err := url.ParseQuery(query)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid project directory"}, nil
	}
	values.Set("roots", "true")
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	const pageSize = 100
	cards := make([]protocol.SessionCatalogCard, 0)
	seenIDs := map[string]bool{}
	seenRawIDs := map[string]bool{}
	var scanBytes int64
	var outputBytes int64
	cardCount := 0
	boundary := false
	for offset := 0; ; offset += pageSize {
		pageValues := url.Values{}
		for key, list := range values {
			pageValues[key] = append([]string(nil), list...)
		}
		pageValues.Set("limit", strconv.Itoa(pageSize))
		pageValues.Set("offset", strconv.Itoa(offset))
		targetURL, err := joinURL(baseURL, "/session", pageValues.Encode())
		if err != nil {
			return protocol.Envelope{}, err
		}
		httpRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return protocol.Envelope{}, err
		}
		response, err := client.Do(httpRequest)
		if err != nil {
			if p.Manager != nil {
				p.Manager.MarkRuntimeError(request.ProjectPath, err)
			}
			return protocol.Envelope{}, err
		}
		if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
			envelope, _, readErr := readLimitedResponse(response)
			response.Body.Close()
			return envelope, readErr
		}
		pageIDs := make([]string, 0, pageSize)
		newRawIDs := 0
		page, readErr := readCatalogSessionArray(response.Body, &scanBytes, func(raw json.RawMessage) error {
			id := sessionID(raw)
			pageIDs = append(pageIDs, id)
			if id != "" && !seenRawIDs[id] {
				seenRawIDs[id] = true
				newRawIDs++
			}
			if id == "" {
				return errInvalidSessionCatalog
			}
			if isSubAgentSession(raw) {
				return nil
			}
			if seenIDs[id] {
				return nil
			}
			seenIDs[id] = true
			card, err := sessionCatalogCard(raw)
			if err != nil {
				return err
			}
			encoded, err := json.Marshal(card)
			if err != nil {
				return err
			}
			separator := int64(0)
			if cardCount > 0 {
				separator = 1
			}
			if outputBytes+int64(len(encoded))+separator > int64(protocol.MaxSessionCatalogBodyBytes)-sessionCatalogBodyOverhead {
				boundary = true
				return errSessionCatalogBodyLimit
			}
			outputBytes += int64(len(encoded)) + separator
			cardCount++
			cards = append(cards, card)
			return nil
		})
		response.Body.Close()
		if readErr != nil {
			if errors.Is(readErr, errPagedScanLimit) || errors.Is(readErr, errSessionCatalogBodyLimit) {
				boundary = true
				break
			}
			return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: errInvalidSessionCatalog.Error()}, nil
		}
		if len(page) > pageSize || (len(page) == pageSize && newRawIDs == 0) {
			boundary = true
			break
		}
		if len(page) < pageSize {
			break
		}
	}
	sort.SliceStable(cards, func(i, j int) bool {
		if cards[i].LastActivityTime != cards[j].LastActivityTime {
			return cards[i].LastActivityTime > cards[j].LastActivityTime
		}
		return cards[i].ID > cards[j].ID
	})
	catalog := protocol.SessionCatalog{Sessions: cards, Truncated: boundary}
	catalog.Revision = sessionCatalogRevision(cards)
	body, err := json.Marshal(catalog)
	if err != nil {
		return protocol.Envelope{}, err
	}
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		for len(cards) > 0 && len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
			cards = cards[:len(cards)-1]
			boundary = true
			catalog = protocol.SessionCatalog{Sessions: cards, Truncated: boundary}
			catalog.Revision = sessionCatalogRevision(cards)
			body, err = json.Marshal(catalog)
			if err != nil {
				return protocol.Envelope{}, err
			}
		}
	}
	if p.Manager != nil {
		remember, err := json.Marshal(cards)
		if err == nil {
			p.Manager.RememberSessions(request.ProjectPath, remember)
		}
	}
	headers := map[string]string(nil)
	if boundary {
		headers = map[string]string{"X-Catalog-Truncated": "true"}
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body, Headers: headers}, nil
}

func readCatalogSessionArray(reader io.Reader, used *int64, consume func(json.RawMessage) error) ([]json.RawMessage, error) {
	start := *used
	limited := &pagedLimitReader{r: reader, remaining: maxPagedUpstreamScan - start}
	defer func() { *used += maxPagedUpstreamScan - start - limited.remaining }()
	decoder := json.NewDecoder(limited)
	opening, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if opening != json.Delim('[') {
		return nil, fmt.Errorf("invalid session response")
	}
	sessions := make([]json.RawMessage, 0)
	for decoder.More() {
		var session json.RawMessage
		if err := decoder.Decode(&session); err != nil {
			return nil, err
		}
		sessions = append(sessions, session)
		if err := consume(session); err != nil {
			return nil, err
		}
	}
	closing, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if closing != json.Delim(']') {
		return nil, fmt.Errorf("invalid session response")
	}
	return sessions, nil
}

func equalStrings(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func sessionCatalogCard(raw json.RawMessage) (protocol.SessionCatalogCard, error) {
	var source struct {
		ID        string                         `json:"id"`
		ParentID  string                         `json:"parentID"`
		ParentId  string                         `json:"parentId"`
		Parent_id string                         `json:"parent_id"`
		Title     string                         `json:"title"`
		Directory string                         `json:"directory"`
		ProjectID string                         `json:"projectID"`
		ProjectId string                         `json:"projectId"`
		UpdatedAt string                         `json:"updatedAt"`
		SeenAt    string                         `json:"seenAt"`
		CreatedAt string                         `json:"createdAt"`
		Cost      *float64                       `json:"cost"`
		Tokens    *protocol.SessionCatalogTokens `json:"tokens"`
		Model     *protocol.SessionCatalogModel  `json:"model"`
		Status    json.RawMessage                `json:"status"`
	}
	if err := json.Unmarshal(raw, &source); err != nil {
		return protocol.SessionCatalogCard{}, err
	}
	parentID := source.ParentID
	if parentID == "" {
		parentID = source.ParentId
	}
	if parentID == "" {
		parentID = source.Parent_id
	}
	projectID := source.ProjectID
	if projectID == "" {
		projectID = source.ProjectId
	}
	activity := sessionActivityTime(raw)
	card := protocol.SessionCatalogCard{ID: source.ID, ParentID: parentID, Title: source.Title, Directory: source.Directory, ProjectID: projectID, UpdatedAt: source.UpdatedAt, SeenAt: source.SeenAt, CreatedAt: source.CreatedAt, Cost: source.Cost, Tokens: source.Tokens, Model: source.Model, LastActivityTime: activity}
	if len(source.Status) > 0 && string(source.Status) != "null" {
		status := &protocol.SessionCatalogStatus{}
		if err := json.Unmarshal(source.Status, status); err != nil {
			if err := json.Unmarshal(source.Status, &status.Type); err != nil {
				return protocol.SessionCatalogCard{}, err
			}
		}
		card.Status = status
	}
	if activity > 0 {
		card.LastActivityAt = time.UnixMilli(activity).UTC().Format(time.RFC3339Nano)
	}
	return card, nil
}

func sessionCatalogRevision(cards []protocol.SessionCatalogCard) string {
	encoded, _ := json.Marshal(cards)
	sum := sha256.Sum256(encoded)
	return fmt.Sprintf("%x", sum[:])
}
func (p *OpencodeProxy) ensureMessageBlobStore() error {
	p.messageBlobOnce.Do(func() {
		if p.MessageBlobs == nil {
			p.MessageBlobs, p.messageBlobInitErr = NewMessageBlobStore("", 0, 0)
		}
	})
	if p.MessageBlobs == nil || p.messageBlobInitErr != nil {
		return fmt.Errorf("message blob store unavailable")
	}
	return nil
}

func (p *OpencodeProxy) handleMessageBlob(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	parts, ok := messageBlobPathParts(request.Path)
	if !ok {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
	}
	off, lim, err := parseBlobRange(request.Query)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid blob range"}, nil
	}
	if p.MessageBlobs == nil || p.messageBlobInitErr != nil {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
	}
	r := messageBlobRef{Project: request.ProjectPath, Session: parts[1], Message: parts[3], Part: parts[5], Blob: parts[7]}
	b, saved, next, eof, err := p.MessageBlobs.Read(r, off, lim)
	if errors.Is(err, errBlobObjectMissing) {
		_ = p.rehydrateMessageBlob(ctx, request, parts[1], parts[3], parts[5], parts[7])
		b, saved, next, eof, err = p.MessageBlobs.Read(r, off, lim)
	}
	if err != nil {
		if errors.Is(err, errInvalidBlobRange) {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid blob range"}, nil
		}
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "blob not found"}, nil
	}
	body, _ := json.Marshal(map[string]any{"blobID": parts[7], "field": saved.Field, "offset": off, "nextOffset": next, "totalBytes": saved.Size, "eof": eof, "encoding": "base64", "dataBase64": base64.StdEncoding.EncodeToString(b)})
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func messageBlobPathParts(path string) ([]string, bool) {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) != 8 || parts[0] != "session" || parts[2] != "message" || parts[4] != "part" || parts[6] != "blob" {
		return nil, false
	}
	for i := 1; i < len(parts); i += 2 {
		decoded, err := url.PathUnescape(parts[i])
		if err != nil || decoded == "" || len(decoded) > 256 || strings.ContainsAny(decoded, "/\x00") || !safeMessageSegment(decoded) {
			return nil, false
		}
		parts[i] = decoded
	}
	if !validBlobID(parts[7]) {
		return nil, false
	}
	return parts, true
}
func safeMessageSegment(v string) bool {
	for _, r := range v {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}
func isMessageBlobNamespace(path string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	return len(parts) >= 7 && parts[0] == "session" && parts[2] == "message" && parts[4] == "part" && parts[6] == "blob"
}

func parseBlobRange(raw string) (int64, int64, error) {
	q, err := url.ParseQuery(raw)
	if err != nil {
		return 0, 0, err
	}
	for key, values := range q {
		if key != "offset" && key != "limit" || len(values) != 1 || values[0] == "" {
			return 0, 0, fmt.Errorf("invalid blob range")
		}
	}
	off, lim := int64(0), int64(defaultBlobChunk)
	if v, ok := q["offset"]; ok {
		off, err = strconv.ParseInt(v[0], 10, 64)
		if err != nil || off < 0 {
			return 0, 0, fmt.Errorf("invalid blob range")
		}
	}
	if v, ok := q["limit"]; ok {
		lim, err = strconv.ParseInt(v[0], 10, 64)
		if err != nil || lim <= 0 || lim > maxBlobChunk {
			return 0, 0, fmt.Errorf("invalid blob range")
		}
	}
	return off, lim, nil
}

func (p *OpencodeProxy) rehydrateMessageBlob(ctx context.Context, request protocol.Envelope, sessionID, messageID, partID, blobID string) error {
	key := strings.Join([]string{request.ProjectPath, sessionID, messageID, partID, blobID}, "\x00")
	p.rehydrateMu.Lock()
	if p.rehydrateNegative != nil {
		if until, ok := p.rehydrateNegative[key]; ok && time.Now().Before(until) {
			p.rehydrateMu.Unlock()
			return fmt.Errorf("rehydration negatively cached")
		}
		delete(p.rehydrateNegative, key)
	}
	if p.rehydrateInFlight == nil {
		p.rehydrateInFlight = map[string]*rehydrateCall{}
		p.rehydrateNegative = map[string]time.Time{}
	}
	if wait, ok := p.rehydrateInFlight[key]; ok {
		p.rehydrateMu.Unlock()
		select {
		case <-wait.done:
			return wait.err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	duration, admitted := sharedRehydrateDuration(ctx, time.Now())
	if !admitted {
		p.rehydrateMu.Unlock()
		return fmt.Errorf("rehydration deadline unavailable")
	}
	if p.rehydrateSlot == nil {
		p.rehydrateSlot = make(chan struct{}, 1)
	}
	select {
	case p.rehydrateSlot <- struct{}{}:
	default:
		p.rehydrateMu.Unlock()
		return fmt.Errorf("rehydration busy")
	}
	call := &rehydrateCall{done: make(chan struct{})}
	p.rehydrateInFlight[key] = call
	p.rehydrateMu.Unlock()
	go func() {
		sharedCtx, cancel := context.WithTimeout(context.Background(), duration)
		defer cancel()
		err := p.MessageBlobs.TouchRef(messageBlobRef{Project: request.ProjectPath, Session: sessionID, Message: messageID, Part: partID, Blob: blobID})
		if err == nil {
			err = p.doRehydrateMessageBlob(sharedCtx, request, sessionID, messageID, partID, blobID)
		}
		p.rehydrateMu.Lock()
		<-p.rehydrateSlot
		delete(p.rehydrateInFlight, key)
		call.err = err
		if err != nil {
			p.rehydrateNegative[key] = time.Now().Add(45 * time.Second)
			if len(p.rehydrateNegative) > 256 {
				oldest := ""
				var when time.Time
				for k, until := range p.rehydrateNegative {
					if oldest == "" || until.Before(when) {
						oldest, when = k, until
					}
				}
				if oldest != "" {
					delete(p.rehydrateNegative, oldest)
				}
			}
		} else {
			delete(p.rehydrateNegative, key)
		}
		close(call.done)
		p.rehydrateMu.Unlock()
	}()
	select {
	case <-call.done:
		return call.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func sharedRehydrateDuration(ctx context.Context, now time.Time) (time.Duration, bool) {
	duration := sharedRehydrateTimeout
	if deadline, ok := ctx.Deadline(); ok {
		remaining := deadline.Sub(now) - rehydrateCompletionMargin
		if remaining <= 0 {
			return 0, false
		}
		if remaining < duration {
			duration = remaining
		}
	}
	return duration, true
}

func (p *OpencodeProxy) doRehydrateMessageBlob(ctx context.Context, request protocol.Envelope, sessionID, messageID, partID, blobID string) error {
	base, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return err
	}
	path := "/session/" + sessionID + "/message/" + messageID
	q, err := p.directoryQuery(path, "", request.ProjectPath)
	if err != nil {
		return err
	}
	target, err := joinURL(base, path, q)
	if err != nil {
		return err
	}
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(hr)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("rehydrate status %d", resp.StatusCode)
	}
	parser := newMessageJSONParser(&pagedLimitReader{r: resp.Body, remaining: maxMessageSourceScan}, p.MessageBlobs, request.ProjectPath)
	compact, generated, err := parser.message()
	if err != nil {
		return err
	}
	if err = parser.space(); err != io.EOF {
		return fmt.Errorf("invalid message response")
	}
	_, err = p.bindBlobsWithLease(compact, generated, request.ProjectPath, sessionID, messageID)
	if err != nil {
		return err
	}
	ref := messageBlobRef{Project: request.ProjectPath, Session: sessionID, Message: messageID, Part: partID, Blob: blobID}
	if _, _, _, _, err = p.MessageBlobs.Read(ref, 0, 1); err != nil {
		return err
	}
	return nil
}

func (p *OpencodeProxy) handleRestart(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if p.Manager == nil {
		return protocol.Envelope{OK: false, Status: http.StatusServiceUnavailable, Error: "opencode manager is unavailable"}, nil
	}
	result, err := p.Manager.Restart(ctx)
	if err != nil {
		zap.L().Warn("opencode restart failed", zap.Error(err))
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
	}
	body, err := json.Marshal(result)
	if err != nil {
		return protocol.Envelope{}, err
	}
	zap.L().Info("opencode restarted", zap.String("serveRoot", result.ServeRoot), zap.String("baseURL", result.BaseURL), zap.Int("pid", result.PID))
	p.pageCache().clear()
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (p *OpencodeProxy) handleCurrentProject(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if p.Manager == nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "current project validation unavailable"}, nil
	}
	if _, err := validateCurrentProjectDirectory(p.Manager, request.ProjectPath); err != nil {
		return invalidCurrentProjectResponse("opencode current project input directory outside workspace roots"), nil
	}
	response, err := p.handle(ctx, request, true)
	if err != nil {
		return protocol.Envelope{}, err
	}
	if !response.OK {
		return response, nil
	}
	var project map[string]json.RawMessage
	if decodeErr := json.Unmarshal(response.Body, &project); decodeErr != nil || project == nil {
		return invalidCurrentProjectResponse("opencode current project response malformed"), nil
	}
	var id string
	if raw, ok := project["id"]; !ok {
		return invalidCurrentProjectResponse("opencode current project missing id"), nil
	} else if decodeErr := json.Unmarshal(raw, &id); decodeErr != nil {
		return invalidCurrentProjectResponse("opencode current project id not a string"), nil
	}
	if strings.TrimSpace(id) == "" {
		return invalidCurrentProjectResponse("opencode current project missing id"), nil
	}
	if id != strings.TrimSpace(id) {
		return invalidCurrentProjectResponse("opencode current project id has surrounding whitespace"), nil
	}
	var worktree string
	if raw, ok := project["worktree"]; !ok {
		return invalidCurrentProjectResponse("opencode current project missing worktree"), nil
	} else if decodeErr := json.Unmarshal(raw, &worktree); decodeErr != nil {
		return invalidCurrentProjectResponse("opencode current project worktree not a string"), nil
	}
	if strings.TrimSpace(worktree) == "" {
		return invalidCurrentProjectResponse("opencode current project missing worktree"), nil
	}
	if worktree != strings.TrimSpace(worktree) {
		return invalidCurrentProjectResponse("opencode current project worktree has surrounding whitespace"), nil
	}
	if isFilesystemRoot(worktree) && id != "global" {
		return invalidCurrentProjectResponse("opencode current project root worktree with non-global id"), nil
	}
	var effectiveID string
	var validatedWorktree string
	var validateErr error
	if id == "global" && isFilesystemRoot(worktree) {
		validatedWorktree, validateErr = validateCurrentProjectDirectory(p.Manager, request.ProjectPath)
		if validateErr != nil || validatedWorktree == "" {
			return invalidCurrentProjectResponse("opencode current project global sentinel with invalid input directory"), nil
		}
		effectiveID = globalProjectEffectiveID(validatedWorktree)
	} else {
		validatedWorktree, validateErr = validateCurrentProjectDirectory(p.Manager, worktree)
		if validateErr != nil {
			return invalidCurrentProjectResponse("opencode current project worktree outside workspace roots"), nil
		}
		if isFilesystemRoot(validatedWorktree) {
			return invalidCurrentProjectResponse("opencode current project resolved worktree is filesystem root"), nil
		}
		if validatedWorktree != worktree {
			return invalidCurrentProjectResponse("opencode current project worktree is not a canonical path"), nil
		}
		effectiveID = id
	}
	idRaw, marshalErr := json.Marshal(effectiveID)
	if marshalErr != nil {
		return protocol.Envelope{}, marshalErr
	}
	worktreeRaw, marshalErr := json.Marshal(validatedWorktree)
	if marshalErr != nil {
		return protocol.Envelope{}, marshalErr
	}
	project["id"] = idRaw
	project["worktree"] = worktreeRaw
	body, marshalErr := json.Marshal(project)
	if marshalErr != nil {
		return protocol.Envelope{}, marshalErr
	}
	response.Body = body
	return response, nil
}

func invalidCurrentProjectResponse(warnMsg string) protocol.Envelope {
	zap.L().Warn(warnMsg)
	return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "invalid current project response"}
}

func isFilesystemRoot(path string) bool {
	if path != filepath.Clean(path) {
		return false
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	if absolute != filepath.Clean(absolute) {
		return false
	}
	volume := filepath.VolumeName(absolute)
	rootPath := volume + string(filepath.Separator)
	return filepath.Clean(absolute) == filepath.Clean(rootPath)
}

func validateCurrentProjectDirectory(manager *OpencodeManager, candidate string) (string, error) {
	lexical, err := manager.validateRequestDirectory(candidate)
	if err != nil || lexical == "" {
		return "", fmt.Errorf("invalid current project directory")
	}
	info, statErr := os.Stat(lexical)
	if statErr != nil || !info.IsDir() {
		return "", fmt.Errorf("invalid current project directory")
	}
	resolved, evalErr := filepath.EvalSymlinks(lexical)
	if evalErr != nil {
		return "", fmt.Errorf("invalid current project directory")
	}
	resolved = filepath.Clean(resolved)
	for _, root := range manager.config.WorkspaceRoots {
		absoluteRoot, rootErr := filepath.Abs(root)
		if rootErr != nil {
			continue
		}
		absoluteRoot = filepath.Clean(absoluteRoot)
		resolvedRoot, evalRootErr := filepath.EvalSymlinks(absoluteRoot)
		if evalRootErr != nil {
			continue
		}
		resolvedRoot = filepath.Clean(resolvedRoot)
		relative, relErr := filepath.Rel(resolvedRoot, resolved)
		if relErr != nil {
			continue
		}
		if relative == "." || (!strings.HasPrefix(relative, "..") && !filepath.IsAbs(relative)) {
			return lexical, nil
		}
	}
	return "", fmt.Errorf("invalid current project directory")
}

func globalProjectEffectiveID(validatedDirectory string) string {
	sum := sha256.Sum256([]byte("code-mirror/global-project\x00" + validatedDirectory))
	return fmt.Sprintf("global_%x", sum[:16])
}

func (p *OpencodeProxy) pageCache() *messagePageCache {
	p.messagePageCacheMu.Lock()
	defer p.messagePageCacheMu.Unlock()
	if p.messagePageCache == nil {
		p.messagePageCache = newMessagePageCache()
	}
	return p.messagePageCache
}

func (p *OpencodeProxy) bindBlobsWithLease(compact []byte, generated map[string]generatedBlob, project, sessionID, messageID string) ([]byte, error) {
	release, err := p.sessionDeleteGate.acquireMutation(sessionID)
	skipBind := err != nil
	if release != nil {
		defer release()
	}
	return bindAndCleanMessageBlobs(compact, generated, p.MessageBlobs, project, sessionID, messageID, skipBind)
}

func (p *OpencodeProxy) handle(ctx context.Context, request protocol.Envelope, retryRestored bool) (protocol.Envelope, error) {
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return protocol.Envelope{}, err
	}
	if request.Method == http.MethodGet && request.Path == "/cm/model-limits" {
		configQuery, queryErr := p.directoryQuery("/config", "", request.ProjectPath)
		if queryErr != nil {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: queryErr.Error()}, nil
		}
		zap.L().Info("opencode model limits requested",
			zap.String("requestDirectory", request.ProjectPath),
			zap.String("baseURL", baseURL),
		)
		return p.handleSanitizedConfig(ctx, baseURL, configQuery, "model limits", sanitizeModelLimits)
	}
	if request.Method == http.MethodGet && request.Path == "/cm/models" {
		configQuery, queryErr := p.directoryQuery("/config", "", request.ProjectPath)
		if queryErr != nil {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: queryErr.Error()}, nil
		}
		zap.L().Info("opencode models requested",
			zap.String("requestDirectory", request.ProjectPath),
			zap.String("baseURL", baseURL),
		)
		return p.handleSanitizedConfig(ctx, baseURL, configQuery, "models", sanitizeModels)
	}
	if p.Manager != nil {
		p.Manager.MarkRequest(request.ProjectPath, request.Method, request.Path)
	}
	proxyQuery, paging, statusSessionIDs := extractPrivateQuery(request.Method, request.Path, request.Query)
	if paging.invalid {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid message paging parameters"}, nil
	}
	proxyQuery, err = p.directoryQuery(request.Path, proxyQuery, request.ProjectPath)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: err.Error()}, nil
	}
	targetURL, err := joinURL(baseURL, request.Path, proxyQuery)
	if err != nil {
		return protocol.Envelope{}, err
	}
	sessionID := messageSessionID(request.Path)
	if request.Method == http.MethodPost && sessionID != "" {
		release, gateErr := p.sessionDeleteGate.acquireMutation(sessionID)
		if gateErr != nil {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session is being deleted"}, nil
		}
		defer release()
	}
	var mutation messagePageCacheMutation
	if request.Method == http.MethodPost {
		mutation = p.pageCache().beginMutation(request.ProjectPath, sessionID)
		defer p.pageCache().endMutation(mutation)
	}
	cacheablePage := !p.isRealtimeSnapshotRequest(request) && request.Method == http.MethodGet && sessionID != "" && paging.enabled() && paging.after == "" && paging.kind == "message" && strings.HasPrefix(request.Path, "/session/") && strings.HasSuffix(request.Path, "/message")
	serveEpoch := uint64(0)
	if p.Manager != nil && p.ResolveBaseURL == nil {
		serveEpoch = p.Manager.ServeEpoch(request.ProjectPath)
	}
	cacheKey := ""
	cacheGeneration := uint64(0)
	if cacheablePage {
		cacheKey = messagePageCacheKey(baseURL, request.ProjectPath, request.Path, request.Query, serveEpoch)
		cacheGeneration = p.pageCache().generationSnapshot()
		if cached, ok := p.pageCache().get(cacheKey, p.MessageBlobs); ok {
			zap.L().Debug("opencode message page cache hit", zap.String("path", request.Path), zap.String("query", request.Query))
			return cached, nil
		}
		zap.L().Debug("opencode message page cache miss", zap.String("path", request.Path), zap.String("query", request.Query))
	}

	httpRequest, err := http.NewRequestWithContext(ctx, request.Method, targetURL, bytes.NewReader(request.Body))
	if err != nil {
		return protocol.Envelope{}, err
	}
	if len(request.Body) > 0 {
		httpRequest.Header.Set("Content-Type", "application/json")
	}

	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	zap.L().Info("opencode proxy request started",
		zap.String("method", request.Method),
		zap.String("path", request.Path),
		zap.String("query", request.Query),
		zap.String("proxyQuery", proxyQuery),
		zap.Int("cmTail", paging.tail),
		zap.Int("cmLimit", paging.limit),
		zap.String("cmBefore", paging.before),
		zap.String("cmCursor", paging.cursor),
		zap.Int("cmWindow", paging.upstreamLimit),
		zap.String("requestDirectory", request.ProjectPath),
		zap.String("targetURL", targetURL),
		zap.Int("requestBytes", len(request.Body)),
	)
	started := time.Now()
	response, err := client.Do(httpRequest)
	upstreamDuration := time.Since(started)
	if err != nil {
		zap.L().Error("opencode proxy request failed",
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("query", request.Query),
			zap.Int("cmTail", paging.tail),
			zap.Int("cmLimit", paging.limit),
			zap.String("cmBefore", paging.before),
			zap.String("cmCursor", paging.cursor),
			zap.Int("cmWindow", paging.upstreamLimit),
			zap.String("requestDirectory", request.ProjectPath),
			zap.String("targetURL", targetURL),
			zap.Duration("duration", upstreamDuration),
			zap.Error(err),
		)
		if retryRestored && p.Manager != nil && request.ProjectPath != "" && p.Manager.InvalidateRestored(request.ProjectPath) {
			p.pageCache().clear()
			return p.handle(ctx, request, false)
		}
		if p.Manager != nil {
			p.Manager.MarkRuntimeError(request.ProjectPath, err)
		}
		return protocol.Envelope{}, err
	}
	defer response.Body.Close()
	readStarted := time.Now()
	var envelope protocol.Envelope
	var stats opencodeResponseStats
	if paging.enabled() && paging.kind == "message" {
		envelope, stats, err = p.readPagedMessageResponse(response, paging, request)
	} else if paging.enabled() && paging.kind == "session" {
		envelope, stats, err = readPagedSessionResponse(response, paging)
	} else if exactSessionID, exactMessageID, exact := protocol.ExactMessagePathIDs(request.Method, request.Path); exact {
		envelope, stats, err = p.readExactMessageResponse(response, request, exactSessionID, exactMessageID)
	} else {
		envelope, stats, err = readLimitedResponse(response)
	}
	if err == nil && stats.anchorMissing && paging.after == "" && paging.upstreamLimit > 0 {
		paging.upstreamLimit = 0
		fallbackURL, fallbackErr := joinURL(baseURL, request.Path, paging.fallbackQuery)
		if fallbackErr != nil {
			return protocol.Envelope{}, fallbackErr
		}
		zap.L().Info("opencode proxy retrying unbounded message page",
			zap.String("method", request.Method),
			zap.String("path", request.Path),
			zap.String("query", request.Query),
			zap.String("proxyQuery", proxyQuery),
			zap.String("fallbackQuery", paging.fallbackQuery),
			zap.String("requestDirectory", request.ProjectPath),
			zap.String("targetURL", fallbackURL),
			zap.String("anchor", paging.before),
		)
		fallbackRequest, fallbackReqErr := http.NewRequestWithContext(ctx, request.Method, fallbackURL, bytes.NewReader(request.Body))
		if fallbackReqErr != nil {
			return protocol.Envelope{}, fallbackReqErr
		}
		fallbackResponse, fallbackReqErr := client.Do(fallbackRequest)
		if fallbackReqErr != nil {
			return protocol.Envelope{}, fallbackReqErr
		}
		defer fallbackResponse.Body.Close()
		envelope, stats, err = p.readPagedMessageResponse(fallbackResponse, paging, request)
	}
	if err == nil && envelope.OK && p.Manager != nil && request.Method == http.MethodGet && request.Path == "/session/status" {
		envelope, stats = p.mergeSessionStatusResponse(request.ProjectPath, statusSessionIDs, envelope, stats)
	}
	if err == nil && envelope.OK && p.Manager != nil && request.Method != http.MethodDelete && strings.HasPrefix(request.Path, "/session") {
		p.Manager.RememberSessions(request.ProjectPath, envelope.Body)
	}
	if err == nil && envelope.OK && request.Method == http.MethodGet && request.Path == "/project" {
		envelope, stats = p.sortProjectResponse(ctx, client, baseURL, envelope, stats)
	}
	if err == nil && envelope.OK && p.Manager != nil && request.Method == http.MethodGet && request.Path == "/project" {
		p.Manager.RememberProjects(envelope.Body)
	}
	if err == nil && envelope.OK && cacheablePage {
		refs, refsOK := messagePageRefs(envelope.Body, request.ProjectPath, sessionID)
		if refsOK {
			if p.pageCache().putAtGeneration(cacheGeneration, cacheKey, request.ProjectPath, sessionID, envelope, refs) {
				zap.L().Debug("opencode message page cache store", zap.String("path", request.Path), zap.Int("refs", len(refs)))
			} else {
				zap.L().Debug("opencode message page cache store skipped", zap.String("reason", "stale generation"), zap.String("path", request.Path))
			}
		} else {
			zap.L().Debug("opencode message page cache skipped", zap.String("reason", "unmappable blob descriptor"), zap.String("path", request.Path))
		}
	}
	readDuration := time.Since(readStarted)
	fields := []zap.Field{
		zap.String("method", request.Method),
		zap.String("path", request.Path),
		zap.String("query", request.Query),
		zap.String("proxyQuery", proxyQuery),
		zap.Int("cmTail", paging.tail),
		zap.Int("cmLimit", paging.limit),
		zap.String("cmBefore", paging.before),
		zap.String("cmAfter", paging.after),
		zap.String("cmCursor", paging.cursor),
		zap.Int("cmWindow", paging.upstreamLimit),
		zap.String("requestDirectory", request.ProjectPath),
		zap.String("targetURL", targetURL),
		zap.Int("upstreamStatus", response.StatusCode),
		zap.Bool("ok", envelope.OK),
		zap.Int("status", envelope.Status),
		zap.Int("responseBytes", stats.bodyBytes),
		zap.Int("messageCount", stats.messageCount),
		zap.Int("returnedTail", stats.returnedTail),
		zap.Int("rawSessionCount", stats.rawSessionCount),
		zap.Int("filteredSessionCount", stats.filteredSessionCount),
		zap.Int("returnedSessionCount", stats.returnedSessionCount),
		zap.Int("rawProjectCount", stats.rawProjectCount),
		zap.Int("filteredProjectCount", stats.filteredProjectCount),
		zap.Int("sortedProjectCount", stats.sortedProjectCount),
		zap.Bool("truncated", stats.truncated),
		zap.Bool("anchorMissing", stats.anchorMissing),
		zap.Int("compressionFields", stats.compression.Fields),
		zap.Int("compressionInputBytes", stats.compression.InputBytes),
		zap.Int("compressionOutputBytes", stats.compression.CompressedBytes),
		zap.Int("truncatedFields", stats.compression.TruncatedFields),
		zap.Int("truncatedInputBytes", stats.compression.TruncatedInputBytes),
		zap.Duration("compressionDuration", stats.compression.Duration),
		zap.Duration("upstreamDuration", upstreamDuration),
		zap.Duration("readDuration", readDuration),
		zap.Duration("duration", time.Since(started)),
	}
	if paging.enabled() && paging.kind == "message" {
		fields = append(fields,
			zap.String("nextCursor", envelope.Headers["X-Next-Cursor"]),
			zap.Bool("hasNextCursor", envelope.Headers["X-Next-Cursor"] != ""),
			zap.Bool("hasLinkHeader", envelope.Headers["Link"] != ""),
		)
	}
	if err != nil {
		zap.L().Error("opencode proxy response failed", append(fields, zap.Error(err))...)
		return protocol.Envelope{}, err
	}
	if !envelope.OK || stats.truncated || stats.bodyBytes > 8<<20 || readDuration > 2*time.Second {
		zap.L().Warn("opencode proxy request completed with attention", fields...)
	} else {
		zap.L().Info("opencode proxy request completed", fields...)
	}
	return envelope, nil
}

type modelLimit struct {
	Name    string `json:"name,omitempty"`
	Context int64  `json:"context,omitempty"`
	Output  int64  `json:"output,omitempty"`
}

type modelInfo struct {
	Key              string   `json:"key"`
	ProviderID       string   `json:"providerID"`
	ProviderName     string   `json:"providerName,omitempty"`
	ModelID          string   `json:"modelID"`
	Name             string   `json:"name,omitempty"`
	Context          int64    `json:"context,omitempty"`
	Output           int64    `json:"output,omitempty"`
	Attachment       bool     `json:"attachment,omitempty"`
	Reasoning        bool     `json:"reasoning,omitempty"`
	Temperature      bool     `json:"temperature,omitempty"`
	ToolCall         bool     `json:"toolCall,omitempty"`
	Status           string   `json:"status,omitempty"`
	InputModalities  []string `json:"inputModalities,omitempty"`
	OutputModalities []string `json:"outputModalities,omitempty"`
}

func (p *OpencodeProxy) handleSanitizedConfig(ctx context.Context, baseURL string, query string, label string, sanitize func([]byte) (any, error)) (protocol.Envelope, error) {
	targetURL, err := joinURL(baseURL, "/config", query)
	if err != nil {
		return protocol.Envelope{}, err
	}
	zap.L().Info("opencode sanitized config fetching config",
		zap.String("targetURL", targetURL),
		zap.String("label", label),
	)
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return protocol.Envelope{}, err
	}
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		zap.L().Warn("opencode sanitized config request failed",
			zap.String("targetURL", targetURL),
			zap.String("label", label),
			zap.Error(err),
		)
		return protocol.Envelope{}, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		zap.L().Warn("opencode sanitized config returned error",
			zap.String("targetURL", targetURL),
			zap.String("label", label),
			zap.Int("status", response.StatusCode),
		)
		envelope, _, err := readLimitedResponse(response)
		return envelope, err
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, protocol.MaxResponseBody+1))
	if err != nil {
		return protocol.Envelope{}, err
	}
	if len(body) > protocol.MaxResponseBody {
		zap.L().Warn("opencode sanitized config response too large",
			zap.String("targetURL", targetURL),
			zap.String("label", label),
			zap.Int("bytes", len(body)),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: fmt.Sprintf("opencode config response exceeds %d byte tunnel limit", protocol.TunnelReadLimit)}, nil
	}
	safeValue, err := sanitize(body)
	if err != nil {
		zap.L().Warn("opencode sanitized config sanitize failed",
			zap.String("targetURL", targetURL),
			zap.String("label", label),
			zap.Error(err),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
	}
	zap.L().Info("opencode sanitized config loaded",
		zap.String("targetURL", targetURL),
		zap.String("label", label),
	)
	safeBody, err := json.Marshal(safeValue)
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: safeBody}, nil
}

type configModel struct {
	Name        string `json:"name"`
	Attachment  bool   `json:"attachment"`
	Reasoning   bool   `json:"reasoning"`
	Temperature bool   `json:"temperature"`
	ToolCall    bool   `json:"tool_call"`
	Status      string `json:"status"`
	Limit       struct {
		Context int64 `json:"context"`
		Output  int64 `json:"output"`
	} `json:"limit"`
	Modalities struct {
		Input  []string `json:"input"`
		Output []string `json:"output"`
	} `json:"modalities"`
}

type configProvider struct {
	Name   string                 `json:"name"`
	Models map[string]configModel `json:"models"`
}

type opencodeConfig struct {
	Provider map[string]configProvider `json:"provider"`
}

func decodeConfig(body []byte) (opencodeConfig, error) {
	var config opencodeConfig
	if err := json.Unmarshal(body, &config); err != nil {
		return opencodeConfig{}, fmt.Errorf("decode opencode config: %w", err)
	}
	return config, nil
}

func sanitizeModelLimits(body []byte) (any, error) {
	config, err := decodeConfig(body)
	if err != nil {
		return nil, err
	}
	limits := make(map[string]modelLimit)
	for providerID, provider := range config.Provider {
		for modelID, model := range provider.Models {
			if model.Limit.Context <= 0 {
				continue
			}
			limits[providerID+"/"+modelID] = modelLimit{
				Name:    model.Name,
				Context: model.Limit.Context,
				Output:  model.Limit.Output,
			}
		}
	}
	return limits, nil
}

func sanitizeModels(body []byte) (any, error) {
	config, err := decodeConfig(body)
	if err != nil {
		return nil, err
	}
	models := make([]modelInfo, 0)
	for providerID, provider := range config.Provider {
		for modelID, model := range provider.Models {
			models = append(models, modelInfo{
				Key:              providerID + "/" + modelID,
				ProviderID:       providerID,
				ProviderName:     provider.Name,
				ModelID:          modelID,
				Name:             model.Name,
				Context:          model.Limit.Context,
				Output:           model.Limit.Output,
				Attachment:       model.Attachment,
				Reasoning:        model.Reasoning,
				Temperature:      model.Temperature,
				ToolCall:         model.ToolCall,
				Status:           model.Status,
				InputModalities:  model.Modalities.Input,
				OutputModalities: model.Modalities.Output,
			})
		}
	}
	return models, nil
}

type messagePaging struct {
	kind           string
	tail           int
	limit          int
	before         string
	after          string
	invalid        bool
	cursor         string
	upstreamLimit  int
	fallbackQuery  string
	ordinaryBefore bool
}

func (p messagePaging) enabled() bool {
	if p.kind == "session" {
		return p.limit > 0
	}
	return p.tail > 0 || (p.limit > 0 && (p.before != "" || p.cursor != "")) || p.after != ""
}

type opencodeResponseStats struct {
	bodyBytes            int
	messageCount         int
	returnedTail         int
	rawSessionCount      int
	filteredSessionCount int
	returnedSessionCount int
	rawProjectCount      int
	filteredProjectCount int
	sortedProjectCount   int
	truncated            bool
	anchorMissing        bool
	compression          compressionStats
}

// filterProjectsToWorkspaceRoots 丢弃 worktree 在 workspace roots 之外的项目。
// Agent 会拒绝这些路径的每个请求，继续列出只会让客户端反复请求一个必然失败的接口。
func (p *OpencodeProxy) filterProjectsToWorkspaceRoots(projects []projectMetadata) []projectMetadata {
	if p.Manager == nil {
		return projects
	}
	kept := make([]projectMetadata, 0, len(projects))
	for _, project := range projects {
		worktree := strings.TrimSpace(project.Worktree)
		if worktree != "" {
			absolute, err := filepath.Abs(worktree)
			if err != nil || !p.Manager.isWorkspaceAllowed(absolute) {
				continue
			}
		}
		kept = append(kept, project)
	}
	return kept
}

func (p *OpencodeProxy) sortProjectResponse(ctx context.Context, client *http.Client, baseURL string, envelope protocol.Envelope, stats opencodeResponseStats) (protocol.Envelope, opencodeResponseStats) {
	projects, ok := decodeProjectMetadata(envelope.Body)
	if !ok {
		return envelope, stats
	}
	stats.rawProjectCount = len(projects)
	projects = p.filterProjectsToWorkspaceRoots(projects)
	stats.filteredProjectCount = stats.rawProjectCount - len(projects)
	collectedSessionIDs := make([]string, 0)
	seenSessionIDs := map[string]bool{}
	for index := range projects {
		projects[index].Order = index
		if projects[index].Worktree == "" {
			projects[index].LastActivityTime = projectFallbackActivityTime(projects[index].Raw)
		} else {
			activityTime, mainSessionIDs, sessionsBody := p.projectSessionActivity(ctx, client, baseURL, projects[index].Worktree)
			projects[index].MainSessionIDs = mainSessionIDs
			for _, sessionID := range mainSessionIDs {
				if sessionID == "" || seenSessionIDs[sessionID] {
					continue
				}
				seenSessionIDs[sessionID] = true
				collectedSessionIDs = append(collectedSessionIDs, sessionID)
			}
			if p.Manager != nil && len(sessionsBody) > 0 {
				p.Manager.RememberSessions(projects[index].Worktree, sessionsBody)
			}
			if activityTime > 0 {
				projects[index].LastActivityTime = activityTime
			} else {
				projects[index].LastActivityTime = projectFallbackActivityTime(projects[index].Raw)
			}
		}
		if projects[index].LastActivityTime > 0 {
			projects[index].Raw["lastActivityAt"] = time.UnixMilli(projects[index].LastActivityTime).UTC().Format(time.RFC3339Nano)
			projects[index].Raw["lastActivityTime"] = projects[index].LastActivityTime
		}
	}
	bulkStatuses := p.bulkSessionStatuses(ctx, client, baseURL, collectedSessionIDs)
	for index := range projects {
		if len(projects[index].MainSessionIDs) == 0 {
			continue
		}
		projects[index].Raw["mainSessionIDs"] = projects[index].MainSessionIDs
		projectStatuses := p.projectSessionStatuses(projects[index].Worktree, projects[index].MainSessionIDs, bulkStatuses)
		if len(projectStatuses) > 0 {
			projects[index].Raw["sessionStatuses"] = projectStatuses
		}
	}
	sort.SliceStable(projects, func(i, j int) bool {
		if projects[i].LastActivityTime != projects[j].LastActivityTime {
			return projects[i].LastActivityTime > projects[j].LastActivityTime
		}
		return projects[i].Order < projects[j].Order
	})
	sorted := make([]map[string]any, 0, len(projects))
	projectOrder := make([]string, 0, len(projects))
	for _, project := range projects {
		sorted = append(sorted, project.Raw)
		projectOrder = append(projectOrder, project.Worktree)
	}
	body, err := json.Marshal(sorted)
	if err != nil || len(body) > protocol.MaxResponseBody {
		return envelope, stats
	}
	stats.bodyBytes = len(body)
	stats.sortedProjectCount = len(sorted)
	zap.L().Info("opencode project response sorted",
		zap.String("baseURL", baseURL),
		zap.Int("rawProjectCount", stats.rawProjectCount),
		zap.Int("filteredProjectCount", stats.filteredProjectCount),
		zap.Int("sortedProjectCount", stats.sortedProjectCount),
		zap.Int("collectedSessionCount", len(collectedSessionIDs)),
		zap.Strings("projectOrder", projectOrder),
	)
	envelope.Body = body
	return envelope, stats
}

func (p *OpencodeProxy) projectSessionActivity(ctx context.Context, client *http.Client, baseURL string, directory string) (int64, []string, json.RawMessage) {
	query := url.Values{}
	query.Set("directory", directory)
	targetURL, err := joinURL(baseURL, "/session", query.Encode())
	if err != nil {
		return 0, nil, nil
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return 0, nil, nil
	}
	response, err := client.Do(request)
	if err != nil {
		zap.L().Warn("opencode project session activity request failed", zap.String("directory", directory), zap.String("targetURL", targetURL), zap.Error(err))
		return 0, nil, nil
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return 0, nil, nil
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, protocol.MaxResponseBody+1))
	if err != nil {
		return 0, nil, nil
	}
	var sessions []json.RawMessage
	if err := json.Unmarshal(body, &sessions); err != nil {
		return 0, nil, nil
	}
	mainSessions := filterMainSessions(sessions)
	maxTime := int64(0)
	mainSessionIDs := make([]string, 0, len(mainSessions))
	for _, session := range mainSessions {
		if activityTime := projectSessionActivityTime(session); activityTime > maxTime {
			maxTime = activityTime
		}
		if id := sessionID(session); id != "" {
			mainSessionIDs = append(mainSessionIDs, id)
		}
	}
	return maxTime, mainSessionIDs, body
}

type projectMetadata struct {
	Raw              map[string]any
	Worktree         string
	Order            int
	LastActivityTime int64
	MainSessionIDs   []string
}

func decodeProjectMetadata(body json.RawMessage) ([]projectMetadata, bool) {
	var rawProjects []map[string]any
	if err := json.Unmarshal(body, &rawProjects); err != nil {
		return nil, false
	}
	projects := make([]projectMetadata, 0, len(rawProjects))
	for _, rawProject := range rawProjects {
		worktree := stringFromAny(rawProject, "worktree")
		if worktree == "" {
			worktree = stringFromAny(rawProject, "directory")
		}
		projects = append(projects, projectMetadata{Raw: rawProject, Worktree: worktree})
	}
	return projects, true
}

func (p *OpencodeProxy) mergeSessionStatusResponse(requestDirectory string, sessionIDs []string, envelope protocol.Envelope, stats opencodeResponseStats) (protocol.Envelope, opencodeResponseStats) {
	if len(sessionIDs) == 0 || p.Manager == nil {
		return envelope, stats
	}
	var statuses map[string]json.RawMessage
	if err := json.Unmarshal(envelope.Body, &statuses); err != nil || statuses == nil {
		return envelope, stats
	}
	fallbacks := p.Manager.SessionRuntimeStatuses(requestDirectory, sessionIDs)
	added := make([]string, 0, len(fallbacks))
	for _, sessionID := range sessionIDs {
		if sessionID == "" || statuses[sessionID] != nil {
			continue
		}
		fallback, ok := fallbacks[sessionID]
		if !ok || fallback.Type == "" || fallback.Type == "unknown" {
			continue
		}
		body, err := json.Marshal(fallback)
		if err != nil {
			continue
		}
		statuses[sessionID] = body
		added = append(added, sessionID)
	}
	if len(added) == 0 {
		return envelope, stats
	}
	body, err := json.Marshal(statuses)
	if err != nil || len(body) > protocol.MaxResponseBody {
		return envelope, stats
	}
	stats.bodyBytes = len(body)
	envelope.Body = body
	zap.L().Info("opencode session status merged runtime fallback",
		zap.String("requestDirectory", requestDirectory),
		zap.Strings("requestedSessionIDs", sessionIDs),
		zap.Strings("addedSessionIDs", added),
		zap.Int("statusCount", len(statuses)),
	)
	return envelope, stats
}

func (p *OpencodeProxy) bulkSessionStatuses(ctx context.Context, client *http.Client, baseURL string, sessionIDs []string) map[string]opencodeSessionRuntimeStatus {
	statuses := map[string]opencodeSessionRuntimeStatus{}
	if len(sessionIDs) == 0 {
		return statuses
	}
	wanted := make(map[string]bool, len(sessionIDs))
	for _, id := range sessionIDs {
		if id != "" {
			wanted[id] = true
		}
	}
	targetURL, err := joinURL(baseURL, "/session/status", "")
	if err != nil {
		zap.L().Warn("opencode bulk session status build URL failed", zap.Error(err))
		return statuses
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		zap.L().Warn("opencode bulk session status request build failed", zap.Error(err))
		return statuses
	}
	response, err := client.Do(request)
	if err != nil {
		zap.L().Warn("opencode bulk session status request failed", zap.String("targetURL", targetURL), zap.Error(err))
		return statuses
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		zap.L().Warn("opencode bulk session status returned error", zap.String("targetURL", targetURL), zap.Int("status", response.StatusCode))
		return statuses
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, protocol.MaxResponseBody+1))
	if err != nil {
		zap.L().Warn("opencode bulk session status read failed", zap.Error(err))
		return statuses
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		zap.L().Warn("opencode bulk session status decode failed", zap.Error(err))
		return statuses
	}
	for sessionID, entry := range raw {
		if !wanted[sessionID] {
			continue
		}
		typed := decodeVisibleSessionStatus(entry)
		if typed == "" {
			continue
		}
		statuses[sessionID] = opencodeSessionRuntimeStatus{Type: typed}
	}
	if p.Manager != nil {
		fallbacks := p.Manager.SessionRuntimeStatuses("", sessionIDs)
		for _, sessionID := range sessionIDs {
			if sessionID == "" || statuses[sessionID].Type != "" {
				continue
			}
			fallback, ok := fallbacks[sessionID]
			if !ok {
				continue
			}
			typed := normalizeActiveSessionStatus(fallback.Type)
			if typed == "" {
				continue
			}
			statuses[sessionID] = opencodeSessionRuntimeStatus{Type: typed}
		}
	}
	zap.L().Info("opencode bulk session status fetched",
		zap.Int("requestedSessionCount", len(sessionIDs)),
		zap.Int("returnedStatusCount", len(statuses)),
	)
	return statuses
}

func (p *OpencodeProxy) projectSessionStatuses(directory string, sessionIDs []string, bulk map[string]opencodeSessionRuntimeStatus) map[string]string {
	result := map[string]string{}
	if len(sessionIDs) == 0 {
		return result
	}
	fallbacks := map[string]opencodeSessionRuntimeStatus{}
	if p.Manager != nil {
		fallbacks = p.Manager.SessionRuntimeStatuses(directory, sessionIDs)
	}
	for _, sessionID := range sessionIDs {
		if sessionID == "" {
			continue
		}
		typed := ""
		if status, ok := bulk[sessionID]; ok {
			typed = normalizeVisibleSessionStatus(status.Type)
		}
		if typed == "" {
			if fallback, ok := fallbacks[sessionID]; ok {
				typed = normalizeActiveSessionStatus(fallback.Type)
			}
		}
		if typed == "" {
			continue
		}
		result[sessionID] = typed
	}
	return result
}

func decodeVisibleSessionStatus(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var status struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &status); err != nil {
		return ""
	}
	return normalizeVisibleSessionStatus(status.Type)
}

func normalizeVisibleSessionStatus(value string) string {
	switch value {
	case "busy", "retry", "attention", "idle":
		return value
	default:
		return ""
	}
}

func normalizeActiveSessionStatus(value string) string {
	switch value {
	case "busy", "retry", "attention":
		return value
	default:
		return ""
	}
}

func extractPrivateQuery(method string, path string, rawQuery string) (string, messagePaging, []string) {
	if method != http.MethodGet {
		return rawQuery, messagePaging{}, nil
	}
	query, err := url.ParseQuery(rawQuery)
	if err != nil {
		return "", messagePaging{invalid: true}, nil
	}
	statusSessionIDs := parseStatusSessionIDs(query.Get("cmSessionIds"))
	query.Del("cmSessionIds")
	if !(path == "/session" || (strings.HasPrefix(path, "/session/") && strings.HasSuffix(path, "/message"))) {
		return query.Encode(), messagePaging{}, statusSessionIDs
	}
	paging := parsePrivatePaging(query)
	query.Del("cmTail")
	query.Del("cmLimit")
	query.Del("cmBefore")
	query.Del("cmCursor")
	query.Del("cmWindow")
	query.Del("cmAfter")
	paging = sanitizePaging(path, paging)
	paging.fallbackQuery = query.Encode()
	applyUpstreamPaging(query, path, paging)
	return query.Encode(), paging, statusSessionIDs
}

func (p *OpencodeProxy) directoryQuery(path string, rawQuery string, requestDirectory string) (string, error) {
	if !opencodePathUsesDirectory(path) {
		return rawQuery, nil
	}
	query, err := url.ParseQuery(rawQuery)
	if err != nil {
		return rawQuery, nil
	}
	existingDirectory := strings.TrimSpace(query.Get("directory"))
	absoluteRequestDirectory := ""
	if p.Manager != nil && strings.TrimSpace(requestDirectory) != "" {
		absoluteRequestDirectory, err = p.Manager.validateRequestDirectory(requestDirectory)
		if err != nil {
			return "", err
		}
	}
	if existingDirectory != "" {
		if p.Manager != nil {
			absoluteExistingDirectory, err := p.Manager.validateRequestDirectory(existingDirectory)
			if err != nil {
				return "", err
			}
			if absoluteRequestDirectory != "" && absoluteExistingDirectory != absoluteRequestDirectory {
				return "", fmt.Errorf("directory query does not match request directory")
			}
			query.Set("directory", absoluteExistingDirectory)
		}
		return query.Encode(), nil
	}
	if absoluteRequestDirectory != "" {
		query.Set("directory", absoluteRequestDirectory)
	} else if strings.TrimSpace(requestDirectory) != "" {
		query.Set("directory", requestDirectory)
	}
	return query.Encode(), nil
}

func opencodePathUsesDirectory(path string) bool {
	if path == "/project" || path == "/global/health" || path == "/global/event" || strings.HasPrefix(path, "/cm/") {
		return false
	}
	if path == "/project/current" || path == "/session" || path == "/session/status" || path == "/permission" || path == "/question" || path == "/file" || path == "/file/content" || path == "/file/status" || path == "/agent" || path == "/config" || path == "/command" || path == "/mcp" || path == "/lsp" || path == "/vcs" || path == "/vcs/diff" || path == "/path" {
		return true
	}
	return strings.HasPrefix(path, "/session/")
}

func parseStatusSessionIDs(value string) []string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	ids := make([]string, 0, len(parts))
	seen := map[string]bool{}
	for _, part := range parts {
		id := strings.TrimSpace(part)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}

func parsePrivatePaging(query url.Values) messagePaging {
	tail, _ := strconv.Atoi(query.Get("cmTail"))
	limit, _ := strconv.Atoi(query.Get("cmLimit"))
	window, _ := strconv.Atoi(query.Get("cmWindow"))
	return messagePaging{tail: tail, limit: limit, before: query.Get("cmBefore"), cursor: query.Get("cmCursor"), after: query.Get("cmAfter"), upstreamLimit: window, ordinaryBefore: query.Get("before") != ""}
}

func sanitizePaging(path string, paging messagePaging) messagePaging {
	paging.tail = clampPagingLimit(paging.tail)
	paging.limit = clampPagingLimit(paging.limit)
	paging.upstreamLimit = clampPagingLimit(paging.upstreamLimit)
	if path == "/session" {
		paging.kind = "session"
		paging.tail = 0
		paging.upstreamLimit = 0
	} else {
		paging.kind = "message"
	}
	if paging.after != "" {
		if !validPrivateMessageID(paging.after) || paging.kind != "message" || paging.tail <= 0 || paging.before != "" || paging.ordinaryBefore || paging.cursor != "" || paging.limit > 0 {
			paging.invalid = true
			return paging
		}
		paging.upstreamLimit = paging.tail
	}
	if paging.tail > 0 && paging.after == "" {
		paging.limit = 0
		paging.before = ""
		paging.cursor = ""
		paging.upstreamLimit = 0
	}
	if paging.cursor != "" {
		paging.before = ""
		paging.upstreamLimit = paging.limit
	}
	if paging.kind == "message" && paging.before != "" && paging.limit > 0 && paging.upstreamLimit < paging.limit {
		paging.upstreamLimit = 0
	}
	if paging.kind == "session" && paging.limit == 0 {
		return messagePaging{}
	}
	return paging
}

func validPrivateMessageID(id string) bool {
	id = strings.TrimSpace(id)
	return id != "" && len(id) <= 256 && !strings.ContainsAny(id, "/\x00")
}

func clampPagingLimit(limit int) int {
	if limit < 0 {
		return 0
	}
	if limit > 500 {
		return 500
	}
	return limit
}

func applyUpstreamPaging(query url.Values, path string, paging messagePaging) {
	if paging.kind == "session" {
		query.Set("roots", "true")
		query.Set("limit", strconv.Itoa(sessionUpstreamScanLimit))
	}
	if paging.kind == "message" && paging.tail > 0 {
		query.Set("limit", strconv.Itoa(paging.tail))
	}
	if paging.kind == "message" && paging.before != "" && paging.upstreamLimit > 0 {
		query.Set("limit", strconv.Itoa(paging.upstreamLimit))
	}
	if paging.kind == "message" && paging.cursor != "" && paging.limit > 0 {
		query.Set("limit", strconv.Itoa(paging.limit))
		query.Set("before", paging.cursor)
	}
}

func readPagedSessionResponse(response *http.Response, paging messagePaging) (protocol.Envelope, opencodeResponseStats, error) {
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return readLimitedResponse(response)
	}
	stats := opencodeResponseStats{}
	headers := opencodeResponseHeaders(response)
	sessions, err := readBoundedSessionArray(&pagedLimitReader{r: response.Body, remaining: maxPagedUpstreamScan})
	if err != nil {
		if errors.Is(err, errPagedScanLimit) {
			return oversizedPagedEnvelope(headers), stats, nil
		}
		return protocol.Envelope{}, stats, err
	}
	stats.rawSessionCount = len(sessions)
	sessions = filterMainSessions(sessions)
	stats.filteredSessionCount = len(sessions)
	sort.SliceStable(sessions, func(i, j int) bool {
		leftTime := sessionActivityTime(sessions[i])
		rightTime := sessionActivityTime(sessions[j])
		if leftTime != rightTime {
			return leftTime > rightTime
		}
		return sessionID(sessions[i]) > sessionID(sessions[j])
	})
	start := 0
	if paging.before != "" {
		start = -1
		for index, session := range sessions {
			if sessionID(session) == paging.before {
				start = index + 1
				break
			}
		}
		if start < 0 {
			sessions = []json.RawMessage{}
		}
	}
	if start > 0 && start <= len(sessions) {
		sessions = sessions[start:]
	}
	if paging.limit > 0 && len(sessions) > paging.limit {
		sessions = sessions[:paging.limit]
	}
	body, err := json.Marshal(sessions)
	if err != nil {
		return protocol.Envelope{}, stats, err
	}
	stats.bodyBytes = len(body)
	stats.messageCount = len(sessions)
	stats.returnedTail = len(sessions)
	stats.returnedSessionCount = len(sessions)
	if len(body) > protocol.MaxResponseBody {
		return oversizedPagedEnvelope(headers), stats, nil
	}
	return protocol.Envelope{OK: true, Status: response.StatusCode, Body: body, Headers: headers}, stats, nil
}

func readBoundedSessionArray(reader io.Reader) ([]json.RawMessage, error) {
	decoder := json.NewDecoder(reader)
	opening, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if opening != json.Delim('[') {
		return nil, fmt.Errorf("invalid session response")
	}
	sessions := make([]json.RawMessage, 0, sessionUpstreamScanLimit)
	for len(sessions) < sessionUpstreamScanLimit && decoder.More() {
		var session json.RawMessage
		if err := decoder.Decode(&session); err != nil {
			return nil, err
		}
		sessions = append(sessions, session)
	}
	if len(sessions) == sessionUpstreamScanLimit && decoder.More() {
		return sessions, nil
	}
	closing, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if closing != json.Delim(']') {
		return nil, fmt.Errorf("invalid session response")
	}
	return sessions, nil
}

func (p *OpencodeProxy) readExactMessageResponse(response *http.Response, request protocol.Envelope, sessionID, messageID string) (protocol.Envelope, opencodeResponseStats, error) {
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return readLimitedResponse(response)
	}
	if err := p.ensureMessageBlobStore(); err != nil {
		return protocol.Envelope{}, opencodeResponseStats{}, err
	}

	stats := opencodeResponseStats{messageCount: 1, returnedTail: 1}
	headers := opencodeResponseHeaders(response)
	ctx := context.Background()
	if response.Request != nil {
		ctx = response.Request.Context()
	}
	parser := newMessageJSONParserContext(ctx, &pagedLimitReader{r: response.Body, remaining: maxMessageSourceScan}, p.MessageBlobs, request.ProjectPath)
	message, generated, err := parser.message()
	if err != nil {
		return protocol.Envelope{}, stats, err
	}
	if err := parser.space(); err != io.EOF {
		return protocol.Envelope{}, stats, fmt.Errorf("invalid exact message response")
	}
	if err = validateExactMessageIdentity(message, sessionID, messageID); err != nil {
		return protocol.Envelope{}, stats, err
	}
	message, err = p.bindBlobsWithLease(message, generated, request.ProjectPath, sessionID, messageID)
	if err != nil {
		return protocol.Envelope{}, stats, err
	}
	if len(message) > maxDecodedMessage {
		return oversizedExactMessageEnvelope(headers), stats, nil
	}
	stats.bodyBytes = len(message)
	return protocol.Envelope{OK: true, Status: response.StatusCode, Body: message, Headers: headers}, stats, nil
}

func validateExactMessageIdentity(message []byte, sessionID, messageID string) error {
	var root map[string]any
	if err := json.Unmarshal(message, &root); err != nil {
		return err
	}
	info, ok := root["info"].(map[string]any)
	if !ok {
		return fmt.Errorf("exact message identity mismatch")
	}
	if stringValue(info["id"]) != messageID || aliasedIdentity(info, "sessionID", "sessionId") != sessionID {
		return fmt.Errorf("exact message identity mismatch")
	}
	parts, ok := root["parts"].([]any)
	if !ok {
		return fmt.Errorf("exact message parts missing")
	}
	for _, item := range parts {
		part, ok := item.(map[string]any)
		if !ok {
			return fmt.Errorf("exact message part identity mismatch")
		}
		if !safeMessageSegment(stringValue(part["id"])) || aliasedIdentity(part, "messageID", "messageId") != messageID || aliasedIdentity(part, "sessionID", "sessionId") != sessionID {
			return fmt.Errorf("exact message part identity mismatch")
		}
	}
	return nil
}

func aliasedIdentity(value map[string]any, primary, alternate string) string {
	first, firstOK := value[primary].(string)
	second, secondOK := value[alternate].(string)
	if firstOK && secondOK && first != second {
		return ""
	}
	if firstOK {
		return first
	}
	if secondOK {
		return second
	}
	return ""
}

func (p *OpencodeProxy) readPagedMessageResponse(response *http.Response, paging messagePaging, request protocol.Envelope) (protocol.Envelope, opencodeResponseStats, error) {
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return readLimitedResponse(response)
	}
	if err := p.ensureMessageBlobStore(); err != nil {
		return protocol.Envelope{}, opencodeResponseStats{}, err
	}

	stats := opencodeResponseStats{returnedTail: paging.tail}
	headers := opencodeResponseHeaders(response)
	reader := newMessageArrayReaderContext(response.Request.Context(), &pagedLimitReader{r: response.Body, remaining: maxMessageSourceScan}, p.MessageBlobs, request.ProjectPath)
	if err := reader.Begin(); err != nil {
		return protocol.Envelope{}, stats, err
	}

	windowSize := paging.tail
	if paging.tail == 0 && paging.limit > 0 {
		windowSize = paging.limit
	}
	if windowSize <= 0 {
		return protocol.Envelope{OK: true, Status: response.StatusCode, Body: []byte("[]"), Headers: headers}, stats, nil
	}

	ring := make([]json.RawMessage, windowSize)
	messages := make([]json.RawMessage, 0, windowSize)
	var beforeMessages []json.RawMessage
	foundBefore := false
	count := 0
	retainedBytes := 0
	for {
		message, generated, done, err := reader.Next()
		if err != nil {
			if errors.Is(err, errPagedScanLimit) {
				return oversizedPagedEnvelope(headers), stats, nil
			}
			return protocol.Envelope{}, stats, err
		}
		if done {
			break
		}
		message, err = p.bindBlobsWithLease(message, generated, request.ProjectPath, messageSessionID(request.Path), "")
		if err != nil {
			return protocol.Envelope{}, stats, err
		}
		if len(message) > maxDecodedMessage {
			return oversizedPagedEnvelope(headers), stats, nil
		}
		if paging.cursor != "" {
			if len(messages) < windowSize {
				messages = append(messages, message)
				retainedBytes += len(message)
			}
		} else if paging.before != "" && messageID(message) == paging.before {
			beforeMessages = orderedRingMessages(ring, count, windowSize)
			foundBefore = true
		}
		if paging.cursor == "" {
			if old := ring[count%windowSize]; old != nil {
				retainedBytes -= len(old)
			}
			ring[count%windowSize] = message
			retainedBytes += len(message)
		}
		if retainedBytes > protocol.MaxResponseBody {
			return oversizedPagedEnvelope(headers), stats, nil
		}
		count++
	}
	stats.messageCount = count

	if paging.after != "" {
		if headers == nil {
			headers = map[string]string{}
		}
		delete(headers, "X-Code-Mirror-Anchor-Found")
		delete(headers, "x-code-mirror-anchor-found")
		tail := orderedRingMessages(ring, count, windowSize)
		anchorIndex := -1
		for index, message := range tail {
			if messageID(message) == paging.after {
				anchorIndex = index
				break
			}
		}
		if anchorIndex >= 0 {
			messages = tail[anchorIndex+1:]
		} else {
			stats.anchorMissing = true
			messages = tail
		}
	} else if paging.cursor == "" {
		messages = beforeMessages
	}
	if paging.cursor == "" && paging.before != "" && !foundBefore {
		stats.anchorMissing = true
		messages = []json.RawMessage{}
	}
	if paging.cursor == "" && paging.before == "" && paging.after == "" {
		messages = orderedRingMessages(ring, count, windowSize)
	}
	for index, message := range messages {
		sanitized, compression, err := truncateImportantFieldsInRawJSON(message)
		if err != nil {
			return protocol.Envelope{}, stats, err
		}
		stats.compression = stats.compression.add(compression)
		if compression.TruncatedFields > 0 {
			messages[index] = sanitized
		}
	}
	body, err := json.Marshal(messages)
	if err != nil {
		return protocol.Envelope{}, stats, err
	}
	stats.bodyBytes = len(body)
	stats.returnedTail = len(messages)
	stats.truncated = count > len(messages)
	if len(body) > protocol.MaxResponseBody {
		return oversizedPagedEnvelope(headers), stats, nil
	}
	if paging.after != "" {
		if !stats.anchorMissing {
			headers["X-Code-Mirror-Anchor-Found"] = "true"
		} else {
			headers["X-Code-Mirror-Anchor-Found"] = "false"
		}
	}
	return protocol.Envelope{OK: true, Status: response.StatusCode, Body: body, Headers: headers}, stats, nil
}

func messageSessionID(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) > 1 && parts[0] == "session" {
		session, err := url.PathUnescape(parts[1])
		if err != nil || session == "" || len(session) > 256 || strings.ContainsAny(session, "/\x00") || !safeMessageSegment(session) {
			return ""
		}
		return session
	}
	return ""
}
func oversizedPagedEnvelope(headers map[string]string) protocol.Envelope {
	return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "opencode paged response exceeds the safety limit", Headers: headers}
}

func oversizedExactMessageEnvelope(headers map[string]string) protocol.Envelope {
	return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "opencode exact message response exceeds the safety limit", Headers: headers}
}

func orderedRingMessages(ring []json.RawMessage, count int, limit int) []json.RawMessage {
	length := count
	if length > limit {
		length = limit
	}
	if length <= 0 {
		return []json.RawMessage{}
	}
	start := 0
	if count > limit {
		start = count % limit
	}
	messages := make([]json.RawMessage, 0, length)
	for i := 0; i < length; i++ {
		messages = append(messages, ring[(start+i)%limit])
	}
	return messages
}

func messageID(message json.RawMessage) string {
	var value struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(message, &value); err != nil {
		return ""
	}
	return value.Info.ID
}

func sessionID(session json.RawMessage) string {
	var value struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(session, &value); err != nil {
		return ""
	}
	return value.ID
}

func filterMainSessions(sessions []json.RawMessage) []json.RawMessage {
	if len(sessions) == 0 {
		return sessions
	}
	mainSessions := sessions[:0]
	for _, session := range sessions {
		if !isSubAgentSession(session) {
			mainSessions = append(mainSessions, session)
		}
	}
	return mainSessions
}

func isSubAgentSession(session json.RawMessage) bool {
	var value map[string]any
	if err := json.Unmarshal(session, &value); err != nil {
		return false
	}
	for _, key := range []string{"parent_id", "parentID", "parentId"} {
		if hasSessionParent(value[key]) {
			return true
		}
	}
	return false
}

func hasSessionParent(value any) bool {
	switch typed := value.(type) {
	case nil:
		return false
	case string:
		return typed != ""
	default:
		return true
	}
}

func projectMetadataTime(project map[string]any) int64 {
	if value := activityTimeFromValue(project["lastActivityAt"], project["lastActivityTime"], project["updatedAt"], project["createdAt"]); value > 0 {
		return value
	}
	if timeValue, ok := project["time"].(map[string]any); ok {
		return activityTimeFromValue(timeValue["updated"], timeValue["initialized"], timeValue["created"])
	}
	return 0
}

func projectFallbackActivityTime(project map[string]any) int64 {
	if value := activityTimeFromValue(project["createdAt"]); value > 0 {
		return value
	}
	if timeValue, ok := project["time"].(map[string]any); ok {
		return activityTimeFromValue(timeValue["initialized"], timeValue["created"])
	}
	return 0
}

func projectSessionActivityTime(session json.RawMessage) int64 {
	var value map[string]any
	if err := json.Unmarshal(session, &value); err != nil {
		return 0
	}
	if activityTime := activityTimeFromValue(value["updatedAt"], value["createdAt"]); activityTime > 0 {
		return activityTime
	}
	if timeValue, ok := value["time"].(map[string]any); ok {
		return activityTimeFromValue(timeValue["updated"], timeValue["created"])
	}
	return activityTimeFromValue(value["time"])
}

func activityTimeFromValue(values ...any) int64 {
	for _, value := range values {
		switch typed := value.(type) {
		case string:
			if typed == "" {
				continue
			}
			if parsed, err := time.Parse(time.RFC3339Nano, typed); err == nil {
				return parsed.UnixMilli()
			}
		case float64:
			if typed > 0 {
				return normalizeActivityMillis(int64(typed))
			}
		case int64:
			if typed > 0 {
				return normalizeActivityMillis(typed)
			}
		case int:
			if typed > 0 {
				return normalizeActivityMillis(int64(typed))
			}
		case json.Number:
			if parsed, err := typed.Int64(); err == nil && parsed > 0 {
				return normalizeActivityMillis(parsed)
			}
		}
	}
	return 0
}

func normalizeActivityMillis(value int64) int64 {
	if value > 0 && value < 1_000_000_000_000 {
		return value * 1000
	}
	return value
}

func sessionActivityTime(session json.RawMessage) int64 {
	var value map[string]any
	if err := json.Unmarshal(session, &value); err != nil {
		return 0
	}
	if activityTime := activityTimeFromValue(value["updatedAt"], value["createdAt"]); activityTime > 0 {
		return activityTime
	}
	if timeValue, ok := value["time"].(map[string]any); ok {
		return activityTimeFromValue(timeValue["updated"], timeValue["created"])
	}
	return activityTimeFromValue(value["time"])
}

func readLimitedResponse(response *http.Response) (protocol.Envelope, opencodeResponseStats, error) {
	stats := opencodeResponseStats{}
	headers := opencodeResponseHeaders(response)
	body, err := io.ReadAll(io.LimitReader(response.Body, protocol.MaxResponseBody+1))
	if err != nil {
		return protocol.Envelope{}, stats, err
	}
	stats.bodyBytes = len(body)
	if len(body) > protocol.MaxResponseBody {
		stats.truncated = true
		return protocol.Envelope{
			OK:      false,
			Status:  http.StatusBadGateway,
			Error:   fmt.Sprintf("opencode response exceeds %d byte tunnel limit", protocol.TunnelReadLimit),
			Headers: headers,
		}, stats, nil
	}
	if len(body) == 0 {
		body = []byte("null")
	}
	if !json.Valid(body) {
		body, _ = json.Marshal(string(body))
		if len(body) > protocol.MaxResponseBody {
			return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "opencode response exceeds the safety limit", Headers: headers}, stats, nil
		}
	}
	stats.bodyBytes = len(body)
	return protocol.Envelope{OK: response.StatusCode >= 200 && response.StatusCode < 300, Status: response.StatusCode, Body: json.RawMessage(body), Headers: headers}, stats, nil
}

func opencodeResponseHeaders(response *http.Response) map[string]string {
	headers := map[string]string{}
	for _, name := range []string{"X-Next-Cursor", "Link"} {
		if value := response.Header.Get(name); value != "" {
			headers[name] = value
		}
	}
	if len(headers) == 0 {
		return nil
	}
	return headers
}

func (p *OpencodeProxy) baseURL(ctx context.Context, requestDirectory string) (string, error) {
	if p.ResolveBaseURL != nil {
		return p.ResolveBaseURL(requestDirectory)
	}
	if p.Manager == nil {
		return "", fmt.Errorf("opencode manager is not configured")
	}
	instance, err := p.Manager.EnsureRunning(ctx, requestDirectory)
	if err != nil {
		zap.L().Error("opencode proxy request failed",
			zap.String("requestDirectory", requestDirectory),
			zap.Error(err),
		)
		return "", err
	}
	return instance.BaseURL(), nil
}

func joinURL(baseURL string, path string, query string) (string, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return "", err
	}
	parsed.Path = path
	parsed.RawQuery = query
	return parsed.String(), nil
}
