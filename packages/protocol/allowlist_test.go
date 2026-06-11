package protocol

import "testing"

func TestIsAllowedOpencodeRequest(t *testing.T) {
	allowed := []struct{ method, path string }{
		{"GET", "/global/health"},
		{"GET", "/session"},
		{"GET", "/session/ses_123/message"},
		{"POST", "/session/ses_123/message"},
		{"POST", "/session/ses_123/prompt_async"},
		{"POST", "/session/ses_123/abort"},
		{"POST", "/session/ses_123/permissions/per_456"},
	}
	for _, test := range allowed {
		if !IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be allowed", test.method, test.path)
		}
	}

	denied := []struct{ method, path string }{
		{"POST", "/session"},
		{"POST", "/config"},
		{"POST", "/session/ses_123/shell"},
		{"POST", "/session/ses_123/permissions"},
		{"POST", "/session/ses_123/permissions/not_permission"},
		{"DELETE", "/session/ses_123"},
	}
	for _, test := range denied {
		if IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be denied", test.method, test.path)
		}
	}
}
