package agent

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"github.com/pion/webrtc/v4"
)

// testDirectBackend 把一个 OpencodeProxy 包装成单后端直连后端，供单元测试
// 直接驱动 DirectManager。生产路径由 BackendRouter 按路由目标分发。
type testDirectBackend struct{ proxy *OpencodeProxy }

func (b testDirectBackend) HandleDirect(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if b.proxy == nil {
		return protocol.Envelope{OK: false, Status: http.StatusServiceUnavailable, Error: "opencode proxy is unavailable"}, nil
	}
	return b.proxy.Handle(ctx, request)
}

func (b testDirectBackend) SubscribeDirectEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if b.proxy == nil {
		return errors.New("opencode events are unavailable")
	}
	return b.proxy.SubscribeEvents(ctx, request, emit)
}

func newDirectTestManager(deviceID string, proxy *OpencodeProxy) *DirectManager {
	if proxy == nil {
		return NewDirectManager(deviceID, nil)
	}
	return NewDirectManager(deviceID, testDirectBackend{proxy: proxy})
}

func TestDirectManagerDispatchIsExact(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	// Ordinary relay requests no longer pass through the direct manager: the
	// router dispatches them to a backend, so an unexpected path fails closed
	// instead of being proxied.
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/global/health"})
	if err != nil || response.Status != http.StatusNotImplemented {
		t.Fatalf("ordinary relay request was served by the direct manager: %#v %v", response, err)
	}
	response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: protocol.DirectOfferPath})
	if err != nil || response.Status != http.StatusNotImplemented {
		t.Fatalf("non-POST offer dispatch: %#v %v", response, err)
	}
	for _, path := range []string{protocol.DirectOfferPath + "/extra", protocol.DirectRenewPath + "/extra", protocol.DirectClosePath + "/extra"} {
		response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: path, CloudOrigin: true})
		if err != nil || response.Status != http.StatusNotImplemented {
			t.Fatalf("child dispatch %q: %#v %v", path, response, err)
		}
	}
	// An offer without the trusted Cloud origin is rejected before parsing.
	response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: []byte("{}")})
	if err != nil || response.Status != http.StatusForbidden {
		t.Fatalf("untrusted offer dispatch: %#v %v", response, err)
	}
	// Renew and close both require the trusted Cloud origin too.
	for _, path := range []string{protocol.DirectRenewPath, protocol.DirectClosePath} {
		response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: path, Body: []byte("{}")})
		if err != nil || response.Status != http.StatusForbidden {
			t.Fatalf("untrusted %q dispatch: %#v %v", path, response, err)
		}
	}
}

func TestDirectBackendResponseNeverMarksABackendError(t *testing.T) {
	// A backend Go error has an unknown outcome: the request may already have
	// reached the backend, so the browser must not replay it on the relay.
	failed := directBackendResponse(protocol.Envelope{}, errors.New("backend failed"))
	if failed.Headers[protocol.DirectFallbackHeader] != "" {
		t.Fatalf("backend Go error was marked for fallback: %#v", failed)
	}
	if failed.OK || failed.Status != http.StatusInternalServerError {
		t.Fatalf("backend Go error envelope = %#v", failed)
	}
	// An error envelope from the backend is equally authoritative.
	envelope := directBackendResponse(protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "upstream failure"}, nil)
	if envelope.Headers[protocol.DirectFallbackHeader] != "" {
		t.Fatalf("backend error envelope was incorrectly marked: %#v", envelope)
	}
	ok := directBackendResponse(protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{}`)}, nil)
	if ok.Headers != nil || !ok.OK {
		t.Fatalf("successful response was rewritten: %#v", ok)
	}
}

func TestDirectFallbackErrorHeader(t *testing.T) {
	if response := directFallbackError(http.StatusTooManyRequests, "unavailable"); response.Headers[protocol.DirectFallbackHeader] != "true" {
		t.Fatalf("fallback response = %#v", response)
	}
	if response := directError(http.StatusTooManyRequests, "unavailable"); response.Headers != nil {
		t.Fatalf("ordinary direct error was marked for fallback: %#v", response)
	}
}

func TestDirectOfferScopeAndExpiry(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	for _, scope := range []protocol.DirectAccessScope{
		{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(-time.Second)},
		{ReadOnly: true, ExpiresAt: time.Now().Add(time.Minute)},
		{FullDevice: true, ReadOnly: true},
		{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(protocol.MaxDirectLeaseDuration + time.Minute)},
	} {
		body, _ := json.Marshal(protocol.DirectOfferRequest{DeviceID: "device", LeaseID: "lease", Scope: scope, OfferSDP: "v=0"})
		response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: body, CloudOrigin: true})
		if err != nil || response.Status != http.StatusBadRequest {
			t.Fatalf("invalid scope accepted: %#v %v", response, err)
		}
	}
}

func TestDirectOfferRequiresTrustedCloudOrigin(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	body, err := json.Marshal(protocol.DirectOfferRequest{
		DeviceID: "device",
		LeaseID:  "untrusted",
		Scope:    protocol.DirectAccessScope{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(time.Minute)},
		OfferSDP: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n",
	})
	if err != nil {
		t.Fatal(err)
	}
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: body})
	if err != nil || response.Status != http.StatusForbidden || len(manager.peers) != 0 {
		t.Fatalf("untrusted direct offer = %#v, %v", response, err)
	}
}

func TestDirectOfferPeerCapIncludesPendingAndActivePeers(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	manager.MaxPeers = 2
	manager.pending["pending"] = true
	manager.peers["active"] = nil
	body, err := json.Marshal(protocol.DirectOfferRequest{
		DeviceID: "device",
		LeaseID:  "new",
		Scope:    protocol.DirectAccessScope{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(time.Minute)},
		OfferSDP: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n",
	})
	if err != nil {
		t.Fatal(err)
	}
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: body, CloudOrigin: true})
	if err != nil || response.Status != http.StatusConflict {
		t.Fatalf("peer cap did not include pending and active peers: %#v %v", response, err)
	}
}

func TestDirectManagerLocalPionEndToEnd(t *testing.T) {
	projectPath := "/workspace/direct-project"
	upstreamRequests := make(chan string, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case upstreamRequests <- r.URL.String():
		default:
		}
		if r.Method != http.MethodGet || r.URL.Path != "/global/health" {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	resolvedDirectories := make(chan string, 1)
	proxy := &OpencodeProxy{ResolveBaseURL: func(directory string) (string, error) {
		select {
		case resolvedDirectories <- directory:
		default:
		}
		return upstream.URL, nil
	}}
	manager := newDirectTestManager("device", proxy)
	t.Cleanup(manager.CloseAll)

	browserPC, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = browserPC.Close() })
	ordered := true
	browserDC, err := browserPC.CreateDataChannel(protocol.DirectDataChannelLabel, &webrtc.DataChannelInit{Ordered: &ordered})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = browserDC.Close() })

	controls := make(chan protocol.DirectControlMessage, 8)
	frames := make(chan []byte, 8)
	browserDC.OnMessage(func(message webrtc.DataChannelMessage) {
		if message.IsString {
			var control protocol.DirectControlMessage
			if err := json.Unmarshal(message.Data, &control); err == nil {
				controls <- control
			}
			return
		}
		frames <- append([]byte(nil), message.Data...)
	})

	offer, err := browserPC.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := browserPC.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-webrtc.GatheringCompletePromise(browserPC):
	case <-time.After(10 * time.Second):
		t.Fatal("browser offer gathering timed out")
	}
	local := browserPC.LocalDescription()
	if local == nil {
		t.Fatal("browser offer is missing")
	}
	offerBody, err := json.Marshal(protocol.DirectOfferRequest{
		DeviceID: "device",
		LeaseID:  "local-pion-lease",
		Scope:    protocol.DirectAccessScope{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(time.Minute)},
		OfferSDP: local.SDP,
		STUNURLs: []string{},
	})
	if err != nil {
		t.Fatal(err)
	}
	answerEnvelope, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: offerBody, CloudOrigin: true})
	if err != nil || answerEnvelope.Status != http.StatusOK {
		t.Fatalf("handle offer: %#v %v", answerEnvelope, err)
	}
	var answer protocol.DirectOfferResponse
	if err := json.Unmarshal(answerEnvelope.Body, &answer); err != nil {
		t.Fatal(err)
	}
	if err := browserPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.AnswerSDP}); err != nil {
		t.Fatal(err)
	}

	select {
	case control := <-controls:
		if control.Type != protocol.DirectControlReady {
			t.Fatalf("control = %#v, want ready", control)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("direct ready control timed out")
	}
	request, err := json.Marshal(protocol.DirectControlMessage{Type: protocol.DirectControlRequest, ID: 73, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/global/health", ProjectPath: projectPath, TimeoutMS: 5_000})
	if err != nil {
		t.Fatal(err)
	}
	if err := browserDC.SendText(string(request)); err != nil {
		t.Fatal(err)
	}

	select {
	case directory := <-resolvedDirectories:
		if directory != projectPath {
			t.Fatalf("resolved project directory = %q, want %q", directory, projectPath)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("upstream resolution timed out")
	}
	select {
	case requestURL := <-upstreamRequests:
		if requestURL != "/global/health" {
			t.Fatalf("upstream URL = %q, want /global/health", requestURL)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("upstream request timed out")
	}

	var compressed bytes.Buffer
	for index := uint32(0); ; index++ {
		select {
		case frame := <-frames:
			header, payload, err := protocol.ParseDirectFrame(frame)
			if err != nil {
				t.Fatal(err)
			}
			if header.Kind != protocol.DirectFrameResponse || header.StreamID != 73 || header.ChunkIndex != index {
				t.Fatalf("unexpected direct frame header: %#v", header)
			}
			if _, err := compressed.Write(payload); err != nil {
				t.Fatal(err)
			}
			if !header.Final {
				continue
			}
			if compressed.Len() != int(header.TotalCompressedSize) {
				t.Fatalf("compressed response size = %d, want %d", compressed.Len(), header.TotalCompressedSize)
			}
			reader, err := gzip.NewReader(&compressed)
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(reader)
			closeErr := reader.Close()
			if err != nil || closeErr != nil {
				t.Fatalf("decompress response: %v %v", err, closeErr)
			}
			var response protocol.Envelope
			if err := json.Unmarshal(data, &response); err != nil {
				t.Fatal(err)
			}
			if response.ID != "73" || response.Status != http.StatusOK || !response.OK || !bytes.Equal(response.Body, []byte(`{"ok":true}`)) {
				t.Fatalf("direct response = %#v", response)
			}
			goto receivedResponse
		case <-time.After(10 * time.Second):
			t.Fatal("direct response frame timed out")
		}
	}

receivedResponse:
	if err := browserDC.Close(); err != nil {
		t.Fatal(err)
	}
	if err := browserPC.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for directPeerPresent(manager, "local-pion-lease") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if directPeerPresent(manager, "local-pion-lease") {
		t.Fatal("manager retained peer after browser close")
	}
}

func TestDirectRequestValidation(t *testing.T) {
	if !validDirectRequest(protocol.DirectControlMessage{Type: protocol.DirectControlRequest, ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/global/health"}, true) {
		t.Fatal("allowed GET was rejected")
	}
	for _, request := range []protocol.DirectControlMessage{
		{ID: 0, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/global/health"},
		{ID: 1, Method: http.MethodGet, Path: "/global/health"},
		{ID: 1, Target: protocol.RouteTargetAgent, Method: http.MethodGet, Path: "/global/health"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/message"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/project"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session"},
		{ID: 1, Target: protocol.RouteTargetPi, Method: http.MethodGet, Path: protocol.PiCodingAgentPath},
		{ID: 1, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: "/global/health"},
	} {
		if validDirectRequest(request, true) {
			t.Fatalf("invalid direct request accepted: %#v", request)
		}
	}
	// A read-only lease never accepts a request body, even on a read route.
	if validDirectRequest(protocol.DirectControlMessage{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/global/health", Body: json.RawMessage(`{}`)}, true) {
		t.Fatal("read-only direct request with a body was accepted")
	}
}

func TestDirectRequestValidationWritable(t *testing.T) {
	allowed := []protocol.DirectControlMessage{
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/session/ses_1/message"},
		{ID: 4, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/abort"},
		{ID: 5, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/permissions/per_1", Body: json.RawMessage(`{"response":"once"}`)},
		{ID: 6, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/cm/restart"},
		{ID: 7, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, ProjectPath: "/work/app", ProjectID: "proj_1", Body: json.RawMessage(`{"operation":"chat.history","cwd":"/work/app","nativeId":"native_1"}`)},
		{ID: 8, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, ProjectPath: "/work/app", ProjectID: "proj_1", Body: json.RawMessage(`{"operation":"approval.respond","cwd":"/work/app","nativeId":"native_1","approvalId":"pia_1","decision":"once"}`)},
	}
	for _, request := range allowed {
		if !validDirectRequest(request, false) {
			t.Fatalf("writable lease rejected %#v", request)
		}
	}
	// Cloud must observe or authorize these writes itself, so a writable lease
	// still keeps them on the relay.
	for _, request := range []protocol.DirectControlMessage{
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/title/regenerate"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/prompt_async", Body: json.RawMessage(`{}`)},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/session/ses_1/message", Body: json.RawMessage(`{"parts":[]}`)},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodPost, Path: "/question/que_1/reply", Body: json.RawMessage(`{}`)},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodDelete, Path: "/session/ses_1"},
		{ID: 1, Target: protocol.RouteTargetOpencode, Method: http.MethodGet, Path: "/project"},
	} {
		if validDirectRequest(request, false) {
			t.Fatalf("relay-only request crossed directly: %#v", request)
		}
	}
}

// TestDirectPiRequestValidation 校验直连 Pi 命令：操作集、命令形状、以及信封
// 与命令的路由一致性（ADR-0097）。
func TestDirectPiRequestValidation(t *testing.T) {
	base := func(body string, readOnly bool) protocol.DirectControlMessage {
		return protocol.DirectControlMessage{ID: 1, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, ProjectPath: "/work/app", ProjectID: "proj_1", Body: json.RawMessage(body)}
	}
	valid := func(body string, readOnly bool) bool { return validDirectRequest(base(body, readOnly), readOnly) }

	// 只读租约只放行读集合。
	if !valid(`{"operation":"chat.history","cwd":"/work/app","nativeId":"native_1"}`, true) {
		t.Fatal("a read-only lease rejected a read operation")
	}
	if !valid(`{"operation":"approval.list","cwd":"/work/app","nativeId":"native_1"}`, true) {
		t.Fatal("a read-only lease rejected approval.list")
	}
	// 写集合在只读租约下拒绝。
	for _, body := range []string{
		`{"operation":"model.set","cwd":"/work/app","nativeId":"native_1","providerId":"p","modelId":"m"}`,
		`{"operation":"approval.respond","cwd":"/work/app","nativeId":"native_1","approvalId":"pia_1","decision":"once"}`,
		`{"operation":"approval.clear","cwd":"/work/app","nativeId":"native_1"}`,
	} {
		if valid(body, true) {
			t.Fatalf("a read-only lease accepted %s", body)
		}
	}
	// 目录同步留在中继；畸形命令两种租约都拒绝。提示与取消在通知改为 Agent
	// 主动上报后可以直连（ADR-0099）。
	for _, body := range []string{
		`{"operation":"session.list","cwd":"/work/app"}`,
		`{"operation":"session.get","cwd":"/work/app","nativeId":"native_1"}`,
		`{"operation":"session.create","cwd":"/work/app"}`,
		`{"operation":"session.name.regenerate","cwd":"/work/app","nativeId":"native_1"}`,
		`{}`,
		`not json`,
	} {
		if valid(body, true) {
			t.Fatalf("a read-only lease accepted %s", body)
		}
		if valid(body, false) {
			t.Fatalf("a writable lease accepted a relay-only or malformed command %s", body)
		}
	}
	// 写集合在可写租约下放行。
	if !valid(`{"operation":"model.set","cwd":"/work/app","nativeId":"native_1","providerId":"p","modelId":"m"}`, false) {
		t.Fatal("a writable lease rejected model.set")
	}
	if !valid(`{"operation":"chat.prompt","cwd":"/work/app","nativeId":"native_1","prompt":"hi"}`, false) {
		t.Fatal("a writable lease rejected chat.prompt")
	}
	if !valid(`{"operation":"chat.cancel","cwd":"/work/app","nativeId":"native_1"}`, false) {
		t.Fatal("a writable lease rejected chat.cancel")
	}
	if valid(`{"operation":"chat.prompt","cwd":"/work/app","nativeId":"native_1","prompt":"hi"}`, true) {
		t.Fatal("a read-only lease accepted chat.prompt")
	}
	// 信封路由必须与命令一致：缺 projectId、cwd 不匹配都会被拒绝。
	mismatch := protocol.DirectControlMessage{ID: 1, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, ProjectPath: "/other", ProjectID: "proj_1", Body: json.RawMessage(`{"operation":"chat.history","cwd":"/work/app","nativeId":"native_1"}`)}
	if validDirectRequest(mismatch, false) {
		t.Fatal("a mismatched project path crossed directly")
	}
	noProject := protocol.DirectControlMessage{ID: 1, Target: protocol.RouteTargetPi, Method: http.MethodPost, Path: protocol.PiCodingAgentPath, ProjectPath: "/work/app", Body: json.RawMessage(`{"operation":"chat.history","cwd":"/work/app","nativeId":"native_1"}`)}
	if validDirectRequest(noProject, false) {
		t.Fatal("a command without a project id crossed directly")
	}
}

func TestDirectPeerRenewOnlyExtends(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	peer := &directPeer{manager: manager, leaseID: "lease", expires: time.Now().Add(time.Minute), requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]protocol.RouteTarget), eventCancels: make(map[protocol.RouteTarget]context.CancelFunc), eventQueue: make(chan queuedDirectEvent, directEventQueue)}
	current := peer.expires
	// A duplicate or earlier deadline must never shorten a lease.
	for _, earlier := range []time.Time{current, current.Add(-time.Minute), {}} {
		if got := peer.renew(earlier); !got.Equal(current) {
			t.Fatalf("renew(%v) = %v, want %v", earlier, got, current)
		}
	}
	later := current.Add(30 * time.Minute)
	if got := peer.renew(later); !got.Equal(later) {
		t.Fatalf("renew = %v, want %v", got, later)
	}
	peer.mu.Lock()
	timer := peer.timer
	peer.mu.Unlock()
	if timer == nil {
		t.Fatal("renew did not reschedule the expiry timer")
	}
	peer.mu.Lock()
	peer.closed = true
	peer.mu.Unlock()
	if got := peer.renew(later.Add(time.Hour)); !got.Equal(later) {
		t.Fatalf("a closed peer accepted a renewal: %v", got)
	}
}

func TestDirectManagerRenewAndCloseRequireKnownLease(t *testing.T) {
	manager := newDirectTestManager("device", nil)
	now := time.Now()
	body, _ := json.Marshal(protocol.DirectRenewRequest{LeaseID: "lease", ExpiresAt: now.Add(time.Minute)})
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectRenewPath, Body: body, CloudOrigin: true})
	if err != nil || response.Status != http.StatusNotFound {
		t.Fatalf("renew of an unknown lease = %#v, %v", response, err)
	}
	for _, invalid := range []protocol.DirectRenewRequest{
		{LeaseID: "lease"},
		{LeaseID: "lease", ExpiresAt: now.Add(-time.Minute)},
		{LeaseID: "lease", ExpiresAt: now.Add(protocol.MaxDirectLeaseDuration + time.Hour)},
		{},
	} {
		body, _ := json.Marshal(invalid)
		response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectRenewPath, Body: body, CloudOrigin: true})
		if err != nil || response.Status != http.StatusBadRequest {
			t.Fatalf("invalid renew %#v = %#v, %v", invalid, response, err)
		}
	}
}

func TestDirectCancelAndPeerCleanup(t *testing.T) {
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	manager := newDirectTestManager("device", nil)
	ctx, cancel := context.WithCancel(context.Background())
	peer := &directPeer{manager: manager, leaseID: "lease", expires: time.Now().Add(time.Minute), pc: pc, ctx: ctx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]protocol.RouteTarget), eventCancels: make(map[protocol.RouteTarget]context.CancelFunc), eventQueue: make(chan queuedDirectEvent, directEventQueue), fast: make(chan struct{}, 8), heavy: make(chan struct{}, 1)}
	manager.peers[peer.leaseID] = peer
	canceled := make(chan struct{})
	var cancelOnce sync.Once
	peer.requests[7] = func() { cancelOnce.Do(func() { close(canceled) }) }
	peer.handleControl(protocol.DirectControlMessage{Type: protocol.DirectControlCancel, ID: 7})
	select {
	case <-canceled:
	case <-time.After(time.Second):
		t.Fatal("request cancellation was not propagated")
	}
	peer.close()
	if manager.peers[peer.leaseID] != nil {
		t.Fatal("closed peer was retained")
	}
}

func TestDirectPeerExpires(t *testing.T) {
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	manager := newDirectTestManager("device", nil)
	ctx, cancel := context.WithCancel(context.Background())
	peer := &directPeer{manager: manager, leaseID: "expiring", expires: time.Now().Add(10 * time.Millisecond), pc: pc, ctx: ctx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]protocol.RouteTarget), eventCancels: make(map[protocol.RouteTarget]context.CancelFunc), eventQueue: make(chan queuedDirectEvent, directEventQueue), fast: make(chan struct{}, 8), heavy: make(chan struct{}, 1)}
	manager.peers[peer.leaseID] = peer
	peer.mu.Lock()
	peer.timer = time.AfterFunc(time.Until(peer.expires), peer.close)
	peer.mu.Unlock()
	deadline := time.Now().Add(time.Second)
	for directPeerPresent(manager, peer.leaseID) && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if directPeerPresent(manager, peer.leaseID) {
		t.Fatal("expired peer was retained")
	}
}

// TestDirectPeerSubscriptionPerTarget 验证同一租约上 Pi 与 OpenCode 的事件
// 订阅可以并存，且帧只投递给对应 target 的订阅者（ADR-0098）。
func TestDirectPeerSubscriptionPerTarget(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer := &directPeer{
		ctx:          ctx,
		subscribers:  make(map[string]protocol.RouteTarget),
		eventCancels: make(map[protocol.RouteTarget]context.CancelFunc),
		eventQueue:   make(chan queuedDirectEvent, directEventQueue),
	}
	piCanceled := false
	opencodeCanceled := false
	if !peer.registerSubscription("sub_pi", protocol.RouteTargetPi, func() { piCanceled = true }) {
		t.Fatal("pi subscription was rejected")
	}
	if !peer.registerSubscription("sub_oc", protocol.RouteTargetOpencode, func() { opencodeCanceled = true }) {
		t.Fatal("opencode subscription was rejected alongside pi")
	}
	if peer.registerSubscription("sub_pi_dup", protocol.RouteTargetPi, func() {}) {
		t.Fatal("a second subscription for the same target was accepted")
	}

	if err := peer.enqueueEvent(protocol.RouteTargetPi, protocol.Envelope{Event: "pi"}); err != nil {
		t.Fatalf("enqueue pi event: %v", err)
	}
	if err := peer.enqueueEvent(protocol.RouteTargetOpencode, protocol.Envelope{Event: "message.updated"}); err != nil {
		t.Fatalf("enqueue opencode event: %v", err)
	}
	subscriptionFor := map[string]string{}
	for i := 0; i < 2; i++ {
		event, ok := peer.nextEvent()
		if !ok {
			t.Fatal("event queue closed early")
		}
		subscriptionFor[event.Event] = event.SubscriptionID
	}
	if subscriptionFor["pi"] != "sub_pi" {
		t.Fatalf("pi event delivered to %q, want sub_pi", subscriptionFor["pi"])
	}
	if subscriptionFor["message.updated"] != "sub_oc" {
		t.Fatalf("opencode event delivered to %q, want sub_oc", subscriptionFor["message.updated"])
	}

	// 取消 Pi 订阅不得影响 OpenCode 流；只有同一 target 的最后一个订阅
	// 消失时才取消上游。
	if target, unsubscribe := peer.dropSubscription("sub_pi"); target != protocol.RouteTargetPi || unsubscribe == nil {
		t.Fatalf("drop pi subscription = (%q, %v), want pi with a cancel func", target, unsubscribe)
	} else {
		unsubscribe()
	}
	if !piCanceled {
		t.Fatal("pi subscription cancel was not invoked")
	}
	if opencodeCanceled {
		t.Fatal("dropping pi also canceled the opencode subscription")
	}
	if _, unsubscribe := peer.dropSubscription("sub_oc"); unsubscribe == nil {
		t.Fatal("dropping the last opencode subscription returned no cancel func")
	} else {
		unsubscribe()
	}
	if !opencodeCanceled {
		t.Fatal("opencode subscription cancel was not invoked")
	}
}

func TestDirectEventQueueReleasesByteBudgetOnReceive(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	peer := &directPeer{
		ctx:            ctx,
		eventQueue:     make(chan queuedDirectEvent, 1),
		eventQueueSize: 1024,
	}
	peer.eventQueue <- queuedDirectEvent{envelope: protocol.Envelope{Event: "updated"}, size: 1024}
	event, ok := peer.nextEvent()
	if !ok || event.Event != "updated" {
		t.Fatalf("event = %#v, ok = %t", event, ok)
	}
	peer.mu.Lock()
	deferredSize := peer.eventQueueSize
	peer.mu.Unlock()
	if deferredSize != 0 {
		t.Fatalf("event queue retained %d bytes after receive", deferredSize)
	}
}

func directPeerPresent(manager *DirectManager, leaseID string) bool {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	return manager.peers[leaseID] != nil
}
