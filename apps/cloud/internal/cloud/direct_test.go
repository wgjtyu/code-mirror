package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

const testDirectOfferSDP = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=sctp-port:5000\r\na=candidate:1 1 udp 1 192.0.2.1 9 typ host\r\n"

func TestDirectConfigDisabledAndNoStore(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device
	recorder := directRequest(t, server, cookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	if recorder.Code != http.StatusOK || recorder.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("config = %d, cache=%q", recorder.Code, recorder.Header().Get("Cache-Control"))
	}
	var response directConfigResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil || response.Enabled || len(response.STUNURLs) != 0 {
		t.Fatalf("disabled config = %#v, %v", response, err)
	}
	recorder = directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/offer", `{"offerSdp":"v=0\\r\\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\\r\\na=sctp-port:5000\\r\\n"}`)
	if recorder.Code != http.StatusNotFound || recorder.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("disabled offer = %d, cache=%q", recorder.Code, recorder.Header().Get("Cache-Control"))
	}
}

func TestDirectEnabledForPiOnlyDevice(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTestBackend(t, server, cookie, "pi-box", "pi").Device

	recorder := directRequest(t, server, cookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	if recorder.Code != http.StatusOK {
		t.Fatalf("config = %d: %s", recorder.Code, recorder.Body.String())
	}
	var response directConfigResponse
	// Session-scoped Pi operations cross directly now (ADR-0097), so a Pi-only
	// device builds a connection like any other device.
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil || !response.Enabled || len(response.STUNURLs) != 1 {
		t.Fatalf("pi direct config = %#v, %v", response, err)
	}
	if response.ReadOnly {
		t.Fatal("device owner must receive a writable direct level")
	}
}

func TestDirectHybridDeviceKeepsAWritableLevel(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTestBackend(t, server, cookie, "hybrid-box", "hybrid").Device

	recorder := directRequest(t, server, cookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	var response directConfigResponse
	if recorder.Code != http.StatusOK || json.NewDecoder(recorder.Body).Decode(&response) != nil {
		t.Fatalf("config = %d: %s", recorder.Code, recorder.Body.String())
	}
	if !response.Enabled {
		t.Fatal("a hybrid device should keep direct mode enabled")
	}
	if response.ReadOnly {
		t.Fatal("device owner must receive a writable direct level")
	}
}

func TestDirectOfferForwardsAuthoritativeScopeAndSTUN(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	requests := make(chan protocol.DirectOfferRequest, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		var offer protocol.DirectOfferRequest
		if err := json.Unmarshal(request.Body, &offer); err != nil {
			t.Fatalf("decode offer: %v", err)
		}
		if !request.CloudOrigin {
			t.Fatal("Cloud direct offer was not provenance stamped")
		}
		requests <- offer
		body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: testDirectOfferSDP, ExpiresAt: offer.Scope.ExpiresAt})
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
	})
	waitForTunnel(t, server, device.Device.ID)
	offerBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	recorder := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(offerBody))
	if recorder.Code != http.StatusOK || recorder.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("offer = %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case offer := <-requests:
		if offer.DeviceID != device.Device.ID || offer.LeaseID == "" || !offer.Scope.FullDevice || !offer.Scope.WritesAllowed() || offer.Scope.ExpiresAt.After(time.Now().Add(protocol.MaxDirectLeaseDuration)) || len(offer.STUNURLs) != 1 || offer.STUNURLs[0] != "stun:stun.example.com:3478" {
			t.Fatalf("unexpected authoritative offer: %#v", offer)
		}
	case <-time.After(time.Second):
		t.Fatal("agent did not receive offer")
	}
}

func TestDirectOfferRejectsRelayAndInvalidAgentAnswer(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		var offer protocol.DirectOfferRequest
		_ = json.Unmarshal(request.Body, &offer)
		body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: "a=candidate:1 1 udp 1 192.0.2.1 9 typ relay", ExpiresAt: offer.Scope.ExpiresAt})
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
	})
	waitForTunnel(t, server, device.Device.ID)
	relaySDP := strings.Replace(testDirectOfferSDP, "a=candidate:1 1 udp 1 192.0.2.1 9 typ host", "a=CANDIDATE:1 1 udp 1 192.0.2.1 9\tTyP\tReLaY", 1)
	relayBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: relaySDP})
	relay := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(relayBody))
	if relay.Code != http.StatusBadRequest {
		t.Fatalf("relay offer = %d", relay.Code)
	}
	invalidBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	invalid := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(invalidBody))
	if invalid.Code != http.StatusBadGateway {
		t.Fatalf("invalid answer = %d: %s", invalid.Code, invalid.Body.String())
	}
}

// TestDirectCloseStampsCloudOriginAndKeepsTunnel 复现回归：Agent 的 handleClose 要求
// CloudOrigin，而 Cloud 的关闭请求漏了这个标记，导致 Agent 返回 403，Cloud 再把整条
// 隧道当失败杀掉。测试用与真实 Agent 相同的校验，并要求关闭后隧道仍然存活。
func TestDirectCloseStampsCloudOriginAndKeepsTunnel(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	closes := make(chan protocol.Envelope, 1)
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		if !request.CloudOrigin {
			return protocol.Envelope{OK: false, Status: http.StatusForbidden, Error: "trusted Cloud origin required"}
		}
		switch request.Path {
		case protocol.DirectOfferPath:
			var offer protocol.DirectOfferRequest
			if err := json.Unmarshal(request.Body, &offer); err != nil {
				t.Fatalf("decode offer: %v", err)
			}
			body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: testDirectOfferSDP, ExpiresAt: offer.Scope.ExpiresAt})
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
		case protocol.DirectClosePath:
			closes <- request
			return protocol.Envelope{OK: true, Status: http.StatusOK}
		}
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "unexpected request"}
	})
	waitForTunnel(t, server, device.Device.ID)
	tunnel := server.tunnels.get(device.Device.ID)
	offerBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	offer := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(offerBody))
	if offer.Code != http.StatusOK {
		t.Fatalf("offer = %d: %s", offer.Code, offer.Body.String())
	}
	var answer protocol.DirectOfferResponse
	if err := json.Unmarshal(offer.Body.Bytes(), &answer); err != nil || answer.LeaseID == "" {
		t.Fatalf("offer answer = %s", offer.Body.String())
	}
	closeBody, _ := json.Marshal(protocol.DirectCloseRequest{LeaseID: answer.LeaseID, Reason: "closed"})
	closed := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/close", string(closeBody))
	if closed.Code != http.StatusOK {
		t.Fatalf("close = %d: %s", closed.Code, closed.Body.String())
	}
	select {
	case request := <-closes:
		if !request.CloudOrigin {
			t.Fatal("direct close was not provenance stamped")
		}
	case <-time.After(time.Second):
		t.Fatal("agent did not receive direct close")
	}
	if tunnel.closedError() != nil {
		t.Fatalf("successful close killed the agent tunnel: %v", tunnel.closedError())
	}
	if server.tunnels.get(device.Device.ID) != tunnel {
		t.Fatal("successful close replaced the agent tunnel")
	}
}

func TestDirectOfferOfflineAndDisconnectPurge(t *testing.T) {
	server, cookie, device, _ := newDirectTestServer(t)
	offlineBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	offline := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(offlineBody))
	if offline.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline offer = %d", offline.Code)
	}
	lease := &directLease{leaseID: "lease_test", userID: "", deviceID: device.Device.ID, tunnel: newAgentTunnel(nil), expiresAt: time.Now().Add(time.Minute), active: true}
	if err := server.directLeases.reserve(lease, server.expireDirectLease); err != nil {
		t.Fatal(err)
	}
	server.directLeases.removeDevice(device.Device.ID)
	if server.directLeases.remove(lease.leaseID) != nil {
		t.Fatal("disconnect purge retained lease")
	}
}

func TestCloseActiveDirectLeasesFailsClosedOnBacklog(t *testing.T) {
	tunnel := newAgentTunnel(nil)
	server := &Server{tunnels: newTunnelRegistry(), directCloseQueue: make(chan directCloseJob, 1)}
	server.tunnels.install("device", tunnel)
	server.directCloseQueue <- directCloseJob{}
	server.closeActiveDirectLeases([]*directLease{{leaseID: "lease_backlog", deviceID: "device", active: true, tunnel: tunnel}})
	if tunnel.closed != ErrTunnelClosed {
		t.Fatalf("full close queue left tunnel open: %v", tunnel.closed)
	}
	if len(server.directCloseQueue) != 1 {
		t.Fatal("full close queue accepted an unbounded deferred job")
	}
}

func TestDirectLogoutWaitsForActiveClose(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	closeReceived := make(chan protocol.DirectCloseRequest, 1)
	allowClose := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		if request.Path != protocol.DirectClosePath {
			t.Fatalf("unexpected request path %q", request.Path)
		}
		var closeRequest protocol.DirectCloseRequest
		if err := json.Unmarshal(request.Body, &closeRequest); err != nil {
			t.Fatalf("decode close: %v", err)
		}
		closeReceived <- closeRequest
		<-allowClose
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, device.Device.ID)
	lease := &directLease{leaseID: "lease_wait", userID: currentUser(t, server, cookie).ID, deviceID: device.Device.ID, expiresAt: time.Now().Add(time.Minute), active: true, tunnel: server.tunnels.get(device.Device.ID)}
	if err := server.directLeases.reserve(lease, server.expireDirectLease); err != nil {
		t.Fatal(err)
	}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- directRequest(t, server, cookie, http.MethodPost, "/api/auth/logout", nil) }()
	select {
	case request := <-closeReceived:
		if request.LeaseID != lease.leaseID || request.Reason != "revoked" {
			t.Fatalf("close request = %#v", request)
		}
	case <-time.After(time.Second):
		t.Fatal("queued close was not sent")
	}
	select {
	case recorder := <-result:
		t.Fatalf("logout returned %d while peer close was pending", recorder.Code)
	default:
	}
	close(allowClose)
	select {
	case recorder := <-result:
		if recorder.Code != http.StatusOK {
			t.Fatalf("logout = %d", recorder.Code)
		}
	case <-time.After(time.Second):
		t.Fatal("logout did not finish after peer close")
	}
}

func TestDeviceLifecycleWaitsForActiveDirectLeaseClose(t *testing.T) {
	for _, operation := range []struct {
		name   string
		method string
		path   string
	}{
		{name: "revoke", method: http.MethodPost, path: "/revoke"},
		{name: "rotate", method: http.MethodPost, path: "/credentials/rotate"},
		{name: "delete", method: http.MethodDelete, path: ""},
	} {
		t.Run(operation.name, func(t *testing.T) {
			server, cookie, device, testServer := newDirectTestServer(t)
			defer testServer.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			closeReceived := make(chan protocol.DirectCloseRequest, 1)
			allowClose := make(chan struct{})
			go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
				if request.Path != protocol.DirectClosePath {
					t.Fatalf("unexpected request path %q", request.Path)
				}
				var closeRequest protocol.DirectCloseRequest
				if err := json.Unmarshal(request.Body, &closeRequest); err != nil {
					t.Fatalf("decode close: %v", err)
				}
				closeReceived <- closeRequest
				<-allowClose
				return protocol.Envelope{OK: true, Status: http.StatusOK}
			})
			waitForTunnel(t, server, device.Device.ID)
			oldTunnel := server.tunnels.get(device.Device.ID)
			lease := &directLease{leaseID: "lease_" + operation.name, userID: currentUser(t, server, cookie).ID, deviceID: device.Device.ID, tunnel: oldTunnel, expiresAt: time.Now().Add(time.Minute), active: true}
			if err := server.directLeases.reserve(lease, server.expireDirectLease); err != nil {
				t.Fatal(err)
			}

			result := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				result <- directRequest(t, server, cookie, operation.method, "/api/devices/"+device.Device.ID+operation.path, nil)
			}()
			select {
			case request := <-closeReceived:
				if request.LeaseID != lease.leaseID || request.Reason != "revoked" {
					t.Fatalf("close request = %#v", request)
				}
			case <-time.After(time.Second):
				t.Fatal("lifecycle operation did not send direct close")
			}
			select {
			case recorder := <-result:
				t.Fatalf("lifecycle response returned %d while direct close was pending", recorder.Code)
			default:
			}
			close(allowClose)
			select {
			case recorder := <-result:
				if recorder.Code != http.StatusOK {
					t.Fatalf("lifecycle response = %d: %s", recorder.Code, recorder.Body.String())
				}
			case <-time.After(time.Second):
				t.Fatal("lifecycle operation did not finish after direct close")
			}
			if oldTunnel.closedError() != ErrTunnelClosed {
				t.Fatalf("response returned before old tunnel force-close: %v", oldTunnel.closedError())
			}
		})
	}
}

func TestDirectLeaseCloseAfterTunnelReplacementLeavesNewTunnelIntact(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(protocol.Envelope) protocol.Envelope {
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, device.Device.ID)
	oldTunnel := server.tunnels.get(device.Device.ID)
	lease := &directLease{leaseID: "lease_replaced", userID: currentUser(t, server, cookie).ID, deviceID: device.Device.ID, tunnel: oldTunnel, expiresAt: time.Now().Add(time.Minute), active: true}
	if err := server.directLeases.reserve(lease, server.expireDirectLease); err != nil {
		t.Fatal(err)
	}

	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(protocol.Envelope) protocol.Envelope {
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if current := server.tunnels.get(device.Device.ID); current != nil && current != oldTunnel {
			if oldTunnel.closedError() != ErrTunnelClosed {
				t.Fatalf("replacement left old tunnel open: %v", oldTunnel.closedError())
			}
			if current.closedError() != nil {
				t.Fatalf("lease teardown closed replacement tunnel: %v", current.closedError())
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("replacement tunnel was not installed")
}

func TestDirectLeaseExpiryCapsNearExpirySession(t *testing.T) {
	now := time.Now().UTC()
	expiresAt, ok := directLeaseExpiry(now, now.Add(50*time.Millisecond))
	if !ok || !expiresAt.Equal(now.Add(50*time.Millisecond)) {
		t.Fatalf("near-expiry session lease = %v, %v", expiresAt, ok)
	}
	if _, ok := directLeaseExpiry(now, now); ok {
		t.Fatal("expired session produced a useful direct lease")
	}
}

func TestDirectLeaseRevocationHooks(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook").Device
	reserveDirectLeaseForTest(t, server, "logout", member.ID, device.ID)
	if recorder := directRequest(t, server, memberCookie, http.MethodPost, "/api/auth/logout", nil); recorder.Code != http.StatusOK || server.directLeases.remove("logout") != nil {
		t.Fatalf("logout did not purge lease: %d", recorder.Code)
	}

	reserveDirectLeaseForTest(t, server, "reset", member.ID, device.ID)
	if recorder := directRequest(t, server, adminCookie, http.MethodPost, "/api/admin/users/"+member.ID+"/reset-password", `{"password":"new-password"}`); recorder.Code != http.StatusOK || server.directLeases.remove("reset") != nil {
		t.Fatalf("reset did not purge lease: %d", recorder.Code)
	}

	reserveDirectLeaseForTest(t, server, "disable", member.ID, device.ID)
	if recorder := directRequest(t, server, adminCookie, http.MethodPost, "/api/admin/users/"+member.ID+"/disable", nil); recorder.Code != http.StatusOK || server.directLeases.remove("disable") != nil {
		t.Fatalf("disable did not purge lease: %d", recorder.Code)
	}

	adminMember := createUser(t, server, adminCookie, `{"username":"other-admin","password":"password123","role":"admin"}`)
	reserveDirectLeaseForTest(t, server, "demotion", adminMember.ID, device.ID)
	if recorder := directRequest(t, server, adminCookie, http.MethodPatch, "/api/admin/users/"+adminMember.ID, `{"role":"member"}`); recorder.Code != http.StatusOK || server.directLeases.remove("demotion") != nil {
		t.Fatalf("admin demotion did not purge lease: %d", recorder.Code)
	}
}

func TestDirectOfferDoesNotActivateAfterLogoutDuringAgentAnswer(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	assertDirectOfferRevokedDuringAgentAnswer(t, server, cookie, device, testServer, func() {
		recorder := directRequest(t, server, cookie, http.MethodPost, "/api/auth/logout", nil)
		if recorder.Code != http.StatusOK {
			t.Fatalf("logout = %d", recorder.Code)
		}
	})
}

func TestDirectOfferDoesNotActivateAfterDisableDuringAgentAnswer(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook")
	shareDeviceForTest(t, server, adminCookie, device.Device.ID, member.ID, resourceRoleViewer)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	assertDirectOfferRevokedDuringAgentAnswer(t, server, memberCookie, device, testServer, func() {
		recorder := directRequest(t, server, adminCookie, http.MethodPost, "/api/admin/users/"+member.ID+"/disable", nil)
		if recorder.Code != http.StatusOK {
			t.Fatalf("disable = %d", recorder.Code)
		}
	})
}

func assertDirectOfferRevokedDuringAgentAnswer(t *testing.T, server *Server, cookie *http.Cookie, device createDeviceResponse, testServer *httptest.Server, revoke func()) {
	t.Helper()
	answer := make(chan struct{})
	received := make(chan protocol.DirectOfferRequest, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		var offer protocol.DirectOfferRequest
		if err := json.Unmarshal(request.Body, &offer); err != nil {
			t.Fatalf("decode offer: %v", err)
		}
		received <- offer
		<-answer
		body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: testDirectOfferSDP, ExpiresAt: offer.Scope.ExpiresAt})
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
	})
	waitForTunnel(t, server, device.Device.ID)
	body, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(body))
	}()
	select {
	case <-received:
	case <-time.After(time.Second):
		t.Fatal("agent did not receive offer")
	}
	revoke()
	close(answer)
	select {
	case recorder := <-result:
		if recorder.Code != http.StatusUnauthorized {
			t.Fatalf("offer after revocation = %d: %s", recorder.Code, recorder.Body.String())
		}
	case <-time.After(time.Second):
		t.Fatal("offer did not finish")
	}
}

func TestDirectLeaseShareDeletionAndRevokedUserClose(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook").Device
	grant := shareDeviceForTest(t, server, adminCookie, device.ID, member.ID, resourceRoleViewer)
	reserveDirectLeaseForTest(t, server, "share-delete", member.ID, device.ID)
	if recorder := directRequest(t, server, adminCookie, http.MethodDelete, "/api/shares/"+grant.ID, nil); recorder.Code != http.StatusOK || server.directLeases.remove("share-delete") != nil {
		t.Fatalf("share deletion did not purge lease: %d", recorder.Code)
	}

	reserveDirectLeaseForTest(t, server, "revoked-close", member.ID, device.ID)
	if recorder := directRequest(t, server, memberCookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/close", `{"leaseId":"revoked-close"}`); recorder.Code != http.StatusOK || server.directLeases.remove("revoked-close") != nil {
		t.Fatalf("revoked user close did not clean up owned lease: %d", recorder.Code)
	}
}

func reserveDirectLeaseForTest(t *testing.T, server *Server, leaseID string, userID string, deviceID string) {
	t.Helper()
	if err := server.directLeases.reserve(&directLease{leaseID: leaseID, userID: userID, deviceID: deviceID, expiresAt: time.Now().Add(time.Minute)}, server.expireDirectLease); err != nil {
		t.Fatal(err)
	}
}

func TestDirectLeaseOwnershipAndCaps(t *testing.T) {
	registry := newDirectLeaseRegistry()
	expires := time.Now().Add(time.Minute)
	for i := 0; i < directUserDeviceLeaseCap; i++ {
		lease := &directLease{leaseID: string(rune('a' + i)), userID: "user", deviceID: "device", expiresAt: expires}
		if err := registry.reserve(lease, func(*directLease) {}); err != nil {
			t.Fatal(err)
		}
	}
	if err := registry.reserve(&directLease{leaseID: "overflow", userID: "user", deviceID: "device", expiresAt: expires}, func(*directLease) {}); err != errDirectLeaseCap {
		t.Fatalf("cap error = %v", err)
	}
	if registry.removeOwned("other", "device", "a") != nil || registry.remove("a") == nil {
		t.Fatal("lease ownership was not enforced")
	}
}

func TestDirectLeaseExpiryRemovesLease(t *testing.T) {
	registry := newDirectLeaseRegistry()
	expired := make(chan *directLease, 1)
	lease := &directLease{leaseID: "expired", userID: "user", deviceID: "device", expiresAt: time.Now().Add(-time.Second), active: true}
	if err := registry.reserve(lease, func(entry *directLease) { expired <- entry }); err != nil {
		t.Fatal(err)
	}
	select {
	case entry := <-expired:
		if entry != lease || registry.remove(lease.leaseID) != nil {
			t.Fatal("expired lease remained registered")
		}
	case <-time.After(time.Second):
		t.Fatal("lease did not expire")
	}
}

func TestDirectConfigHidesProjectOnlyAccess(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: t.TempDir() + "/cloud.db"})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook").Device
	server.cacheOpencodeMetadata(device.OwnerUserID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{Body: []byte(`[{"id":"project","worktree":"/workspace/app"}]`)})
	projects, err := server.resources.listProjects()
	if err != nil || len(projects) != 1 {
		t.Fatalf("cached projects = %#v, %v", projects, err)
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projects[0].ID, member.ID, resourceRoleViewer)
	recorder := directRequest(t, server, memberCookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("project-only direct config = %d", recorder.Code)
	}
	shareDeviceForTest(t, server, adminCookie, device.ID, member.ID, resourceRoleViewer)
	recorder = directRequest(t, server, memberCookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	if recorder.Code != http.StatusOK {
		t.Fatalf("device grant direct config = %d", recorder.Code)
	}
}

// directTestSTUNURLs is the STUN list the direct tests publish. The list moved
// from Cloud configuration to an admin-managed setting, so every test server
// that needs direct mode enabled seeds it explicitly.
var directTestSTUNURLs = []string{"stun:stun.example.com:3478"}

// newDirectTestServerWithSettings builds a DB-backed server and stores the test
// STUN list, because an absent setting now means the built-in default list.
func newDirectTestServerWithSettings(t *testing.T, config Config) *Server {
	t.Helper()
	server := NewServer(config)
	if _, err := server.directSettings.updateSTUNURLs(directTestSTUNURLs); err != nil {
		t.Fatalf("seed direct STUN settings: %v", err)
	}
	return server
}

func newDirectTestServer(t *testing.T) (*Server, *http.Cookie, createDeviceResponse, *httptest.Server) {
	t.Helper()
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook")
	return server, cookie, device, httptest.NewServer(server.Handler())
}

func directRequest(t *testing.T, server *Server, cookie *http.Cookie, method string, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *strings.Reader
	switch value := body.(type) {
	case string:
		reader = strings.NewReader(value)
	default:
		reader = strings.NewReader("")
	}
	request := httptest.NewRequest(method, path, reader)
	if cookie != nil {
		request.AddCookie(cookie)
	}
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func runDirectTestAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, respond func(protocol.Envelope) protocol.Envelope) {
	t.Helper()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + deviceID
	headers := http.Header{"Authorization": []string{"Bearer " + token}}
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	for {
		var request protocol.Envelope
		if wsjson.Read(ctx, conn, &request) != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		response := respond(request)
		response.ID = request.ID
		response.Type = protocol.MessageTypeResponse
		if wsjson.Write(ctx, conn, response) != nil {
			return
		}
	}
}
