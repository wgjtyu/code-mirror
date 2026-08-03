package agent

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"github.com/pion/webrtc/v4"
)

func TestDirectManagerInternalDispatchIsExact(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/health" {
			t.Fatalf("unexpected upstream path %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()
	proxy := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	manager := NewDirectManager("device", proxy)
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/global/health"})
	if err != nil || !response.OK || response.Status != http.StatusOK {
		t.Fatalf("ordinary relay request was not delegated: %#v %v", response, err)
	}
	response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: protocol.DirectOfferPath})
	if err != nil || response.Status != http.StatusForbidden {
		t.Fatalf("non-exact offer dispatch: %#v %v", response, err)
	}
	response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath + "/extra"})
	if err != nil || response.Status != http.StatusForbidden {
		t.Fatalf("offer child dispatch: %#v %v", response, err)
	}
}

func TestDirectManagerMarksOnlyProxyGoErrorsForFallback(t *testing.T) {
	manager := NewDirectManager("device", &OpencodeProxy{ResolveBaseURL: func(string) (string, error) {
		return "", context.DeadlineExceeded
	}})
	response, err := manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/global/health"})
	if err != nil || response.Headers[protocol.DirectFallbackHeader] != "true" {
		t.Fatalf("proxy Go error was not marked for fallback: %#v %v", response, err)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream failure", http.StatusBadGateway)
	}))
	defer upstream.Close()
	manager.Proxy = &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	response, err = manager.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/global/health"})
	if err != nil || response.Status != http.StatusBadGateway || response.Headers[protocol.DirectFallbackHeader] != "" {
		t.Fatalf("upstream envelope error was incorrectly marked: %#v %v", response, err)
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
	manager := NewDirectManager("device", nil)
	for _, scope := range []protocol.DirectAccessScope{
		{FullDevice: true, ReadOnly: true, ExpiresAt: time.Now().Add(-time.Second)},
		{FullDevice: true, ReadOnly: false, ExpiresAt: time.Now().Add(time.Minute)},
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
	manager := NewDirectManager("device", nil)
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
	manager := NewDirectManager("device", nil)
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
	manager := NewDirectManager("device", proxy)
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
	request, err := json.Marshal(protocol.DirectControlMessage{Type: protocol.DirectControlRequest, ID: 73, Method: http.MethodGet, Path: "/global/health", ProjectPath: projectPath, TimeoutMS: 5_000})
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
	if !validDirectRequest(protocol.DirectControlMessage{Type: protocol.DirectControlRequest, ID: 1, Method: http.MethodGet, Path: "/global/health"}) {
		t.Fatal("allowed GET was rejected")
	}
	for _, request := range []protocol.DirectControlMessage{
		{ID: 0, Method: http.MethodGet, Path: "/global/health"},
		{ID: 1, Method: http.MethodPost, Path: "/session/ses_1/message"},
		{ID: 1, Method: http.MethodGet, Path: "/project"},
		{ID: 1, Method: http.MethodGet, Path: "/global/health", Body: json.RawMessage(`{}`)},
	} {
		if validDirectRequest(request) {
			t.Fatalf("invalid direct request accepted: %#v", request)
		}
	}
}

func TestDirectCancelAndPeerCleanup(t *testing.T) {
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	manager := NewDirectManager("device", nil)
	ctx, cancel := context.WithCancel(context.Background())
	peer := &directPeer{manager: manager, leaseID: "lease", expires: time.Now().Add(time.Minute), pc: pc, ctx: ctx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]struct{}), eventQueue: make(chan queuedDirectEvent, directEventQueue), fast: make(chan struct{}, 8), heavy: make(chan struct{}, 1)}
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
	manager := NewDirectManager("device", nil)
	ctx, cancel := context.WithCancel(context.Background())
	peer := &directPeer{manager: manager, leaseID: "expiring", expires: time.Now().Add(10 * time.Millisecond), pc: pc, ctx: ctx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]struct{}), eventQueue: make(chan queuedDirectEvent, directEventQueue), fast: make(chan struct{}, 8), heavy: make(chan struct{}, 1)}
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
