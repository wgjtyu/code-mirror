package cloud

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestDirectRenewExtendsLeaseAndAgentDeadline(t *testing.T) {
	server, cookie, device, testServer := newDirectTestServer(t)
	defer testServer.Close()
	offers := make(chan protocol.DirectOfferRequest, 1)
	renews := make(chan protocol.DirectRenewRequest, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		switch request.Path {
		case protocol.DirectOfferPath:
			var offer protocol.DirectOfferRequest
			if err := json.Unmarshal(request.Body, &offer); err != nil {
				t.Fatalf("decode offer: %v", err)
			}
			offers <- offer
			body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: testDirectOfferSDP, ExpiresAt: offer.Scope.ExpiresAt})
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
		case protocol.DirectRenewPath:
			var renew protocol.DirectRenewRequest
			if err := json.Unmarshal(request.Body, &renew); err != nil {
				t.Fatalf("decode renew: %v", err)
			}
			if !request.CloudOrigin {
				t.Fatal("Cloud direct renew was not provenance stamped")
			}
			renews <- renew
			body, _ := json.Marshal(protocol.DirectRenewResponse{LeaseID: renew.LeaseID, ExpiresAt: renew.ExpiresAt})
			return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
		default:
			t.Fatalf("unexpected request path %q", request.Path)
		}
		return protocol.Envelope{OK: false, Status: http.StatusNotImplemented}
	})
	waitForTunnel(t, server, device.Device.ID)
	offerBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	if recorder := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(offerBody)); recorder.Code != http.StatusOK {
		t.Fatalf("offer = %d: %s", recorder.Code, recorder.Body.String())
	}
	var offer protocol.DirectOfferRequest
	select {
	case offer = <-offers:
	case <-time.After(time.Second):
		t.Fatal("agent did not receive offer")
	}

	renewBody, _ := json.Marshal(protocol.DirectRenewRequest{LeaseID: offer.LeaseID})
	renewed := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/renew", string(renewBody))
	if renewed.Code != http.StatusOK {
		t.Fatalf("renew = %d: %s", renewed.Code, renewed.Body.String())
	}
	select {
	case renew := <-renews:
		if renew.LeaseID != offer.LeaseID || !renew.ExpiresAt.After(offer.Scope.ExpiresAt) {
			t.Fatalf("agent renew = %#v, offer deadline %v", renew, offer.Scope.ExpiresAt)
		}
	case <-time.After(time.Second):
		t.Fatal("agent did not receive renew")
	}
	var answer protocol.DirectRenewResponse
	if err := json.NewDecoder(renewed.Body).Decode(&answer); err != nil || answer.LeaseID != offer.LeaseID {
		t.Fatalf("renew answer = %#v, %v", answer, err)
	}
	lease := server.directLeases.get(offer.LeaseID)
	if lease == nil || !lease.expiresAt.Equal(answer.ExpiresAt) {
		t.Fatalf("lease deadline = %#v, want %v", lease, answer.ExpiresAt)
	}
	if lease.readOnly {
		t.Fatal("device owner renewal must stay writable")
	}
}

func TestDirectRenewRejectsUnknownAndForeignLease(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook").Device
	shareDeviceForTest(t, server, adminCookie, device.ID, member.ID, resourceRoleViewer)
	reserveDirectLeaseForTest(t, server, "owned-by-admin", currentUser(t, server, adminCookie).ID, device.ID)

	unknown := directRequest(t, server, memberCookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/renew", `{"leaseId":"missing"}`)
	if unknown.Code != http.StatusNotFound {
		t.Fatalf("unknown lease renew = %d", unknown.Code)
	}
	// A lease that belongs to another user must not be renewable even when this
	// user can reach the device.
	foreign := directRequest(t, server, memberCookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/renew", `{"leaseId":"owned-by-admin"}`)
	if foreign.Code != http.StatusNotFound || server.directLeases.remove("owned-by-admin") == nil {
		t.Fatalf("foreign lease renew = %d", foreign.Code)
	}
}

func TestDirectRenewRefusedWhenDirectDisabled(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device
	reserveDirectLeaseForTest(t, server, "lease_disabled", currentUser(t, server, cookie).ID, device.ID)
	if _, err := server.directSettings.updateSTUNURLs(nil); err != nil {
		t.Fatal(err)
	}
	recorder := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/renew", `{"leaseId":"lease_disabled"}`)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("disabled direct renew = %d", recorder.Code)
	}
}

func TestDirectRenewClosesLeaseAfterLevelChange(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook")
	grant := shareDeviceForTest(t, server, adminCookie, device.Device.ID, member.ID, resourceRoleOperator)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(protocol.Envelope) protocol.Envelope {
		return protocol.Envelope{OK: true, Status: http.StatusOK}
	})
	waitForTunnel(t, server, device.Device.ID)
	tunnel := server.tunnels.get(device.Device.ID)
	reserveWritableDirectLeaseForTest(t, server, "lease_level", member.ID, device.Device.ID, tunnel)
	// A demotion to viewer must not extend the writable lease in place, because
	// the Agent would keep accepting writes the user no longer holds.
	if recorder := directRequest(t, server, adminCookie, http.MethodPatch, "/api/shares/"+grant.ID, `{"role":"viewer"}`); recorder.Code != http.StatusOK {
		t.Fatalf("role update = %d: %s", recorder.Code, recorder.Body.String())
	}
	reserveWritableDirectLeaseForTest(t, server, "lease_level", member.ID, device.Device.ID, tunnel)
	recorder := directRequest(t, server, memberCookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/renew", `{"leaseId":"lease_level"}`)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("renew after demotion = %d: %s", recorder.Code, recorder.Body.String())
	}
	if server.directLeases.remove("lease_level") != nil {
		t.Fatal("a lease with a stale level survived renewal")
	}
}

func TestDirectOfferReadOnlyForViewerGrant(t *testing.T) {
	server := newDirectTestServerWithSettings(t, Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "macbook")
	shareDeviceForTest(t, server, adminCookie, device.Device.ID, member.ID, resourceRoleViewer)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	offers := make(chan protocol.DirectOfferRequest, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runDirectTestAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, func(request protocol.Envelope) protocol.Envelope {
		var offer protocol.DirectOfferRequest
		if err := json.Unmarshal(request.Body, &offer); err != nil {
			t.Fatalf("decode offer: %v", err)
		}
		offers <- offer
		body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: testDirectOfferSDP, ExpiresAt: offer.Scope.ExpiresAt})
		return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}
	})
	waitForTunnel(t, server, device.Device.ID)
	offerBody, _ := json.Marshal(browserDirectOfferRequest{OfferSDP: testDirectOfferSDP})
	if recorder := directRequest(t, server, memberCookie, http.MethodPost, "/api/devices/"+device.Device.ID+"/direct/offer", string(offerBody)); recorder.Code != http.StatusOK {
		t.Fatalf("viewer offer = %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case offer := <-offers:
		if !offer.Scope.ReadOnly {
			t.Fatalf("viewer lease must be read-only: %#v", offer.Scope)
		}
	case <-time.After(time.Second):
		t.Fatal("agent did not receive offer")
	}
}

func TestDirectLeaseRenewRegistry(t *testing.T) {
	registry := newDirectLeaseRegistry()
	lease := &directLease{leaseID: "renewable", userID: "user", deviceID: "device", expiresAt: time.Now().Add(time.Minute), active: true}
	if err := registry.reserve(lease, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	// Ownership and activation are both required.
	if _, ok := registry.renew("renewable", "other", "device", time.Now().Add(time.Hour), func(*directLease) {}); ok {
		t.Fatal("renew accepted a foreign owner")
	}
	if _, ok := registry.renew("renewable", "user", "other", time.Now().Add(time.Hour), func(*directLease) {}); ok {
		t.Fatal("renew accepted a foreign device")
	}
	inactive := &directLease{leaseID: "inactive", userID: "user", deviceID: "device", expiresAt: time.Now().Add(time.Minute)}
	if err := registry.reserve(inactive, func(*directLease) {}); err != nil {
		t.Fatal(err)
	}
	if _, ok := registry.renew("inactive", "user", "device", time.Now().Add(time.Hour), func(*directLease) {}); ok {
		t.Fatal("renew accepted an inactive lease")
	}
	deadline := time.Now().Add(time.Hour)
	entry, ok := registry.renew("renewable", "user", "device", deadline, func(*directLease) {})
	if !ok || entry != lease || !lease.expiresAt.Equal(deadline) {
		t.Fatalf("renew = %#v, %v, deadline %v", entry, ok, lease.expiresAt)
	}
	if registry.remove("renewable") == nil {
		t.Fatal("renewed lease was not registered")
	}
}

func reserveWritableDirectLeaseForTest(t *testing.T, server *Server, leaseID string, userID string, deviceID string, tunnel *agentTunnel) {
	t.Helper()
	if err := server.directLeases.reserve(&directLease{leaseID: leaseID, userID: userID, deviceID: deviceID, tunnel: tunnel, expiresAt: time.Now().Add(time.Minute), active: true}, server.expireDirectLease); err != nil {
		t.Fatal(err)
	}
}
