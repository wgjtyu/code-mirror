package cloud

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestOpencodeRPCTimeout(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		want         time.Duration
	}{
		{http.MethodGet, "/health", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses_1/message", opencodeLargeMessageRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1", opencodeLargeMessageRPCTimeout},
		{http.MethodGet, "/session/ses%5F1/message/msg%5F1", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1/part/part_1/blob/" + strings.Repeat("a", 64), opencodeLargeMessageRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1/part/part_1/blob/" + strings.Repeat("%61", 64), opencodeLargeMessageRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/", opencodeDefaultRPCTimeout},
		{http.MethodPost, "/session/ses_1/message/msg_1", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1/", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1/part", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses%2F1/message/msg_1", opencodeDefaultRPCTimeout},
		{http.MethodGet, "/session/ses_1/message/msg_1/part/part_1/blob", opencodeDefaultRPCTimeout},
		{http.MethodPost, "/session/ses_1/message", opencodeDefaultRPCTimeout},
		{http.MethodPost, "/session/ses_1/title/regenerate", opencodeTitleRegenerateTimeout},
		{http.MethodGet, "/session/ses_1/title/regenerate", opencodeDefaultRPCTimeout},
		{http.MethodPost, "/session/ses_1/title/regenerate/extra", opencodeDefaultRPCTimeout},
		{http.MethodPost, "/session/ses%5F1/title/regenerate", opencodeDefaultRPCTimeout},
	} {
		if got := opencodeRPCTimeout(protocol.Envelope{Method: tc.method, Path: tc.path}); got != tc.want {
			t.Fatalf("%s %s timeout=%s want %s", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestSessionIDFromPathUnescapesSafeSegment(t *testing.T) {
	for _, tc := range []struct{ path, want string }{
		{"/session/ses%5F1/message", "ses_1"},
		{"/session/ses%2Fbad/message", ""},
		{"/session/ses%ZZ/message", ""},
		{"/session/ses%00bad/message", ""},
	} {
		if got := sessionIDFromPath(tc.path); got != tc.want {
			t.Fatalf("%s: got %q want %q", tc.path, got, tc.want)
		}
	}
}
