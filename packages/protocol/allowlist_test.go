package protocol

import "testing"

func TestIsAllowedOpencodeRequest(t *testing.T) {
	allowed := []struct{ method, path string }{
		{"GET", "/global/health"},
		{"GET", "/cm/models"},
		{"GET", "/cm/model-limits"},
		{"GET", "/project"},
		{"GET", "/session"},
		{"GET", "/permission"},
		{"GET", "/question"},
		{"GET", "/session/ses_123/message"},
		{"POST", "/cm/restart"},
		{"POST", "/session"},
		{"POST", "/session/ses_123/message"},
		{"POST", "/session/ses_123/prompt_async"},
		{"POST", "/session/ses_123/abort"},
		{"POST", "/session/ses_123/permissions/per_456"},
		{"POST", "/session/ses_123/title/regenerate"},
		{"POST", "/question/que_123/reply"},
		{"POST", "/question/que_123/reject"},
	}
	for _, test := range allowed {
		if !IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be allowed", test.method, test.path)
		}
	}

	denied := []struct{ method, path string }{
		{"POST", "/config"},
		{"POST", "/session/ses_123/shell"},
		{"POST", "/session/ses_123/permissions"},
		{"POST", "/session/ses_123/permissions/not_permission"},
		{"POST", "/question"},
		{"POST", "/question/que_123"},
		{"POST", "/question/que_123/update"},
		{"DELETE", "/session/ses_123"},
		{"PATCH", "/session/ses_123"},
		{"POST", "/session//title/regenerate"},
		{"POST", "/session/id/title/regenerate"},
		{"POST", "/session/ses_123/title/regenerate/extra"},
		{"POST", "/session/ses%2F123/title/regenerate"},
		{"POST", "/session/ses%00123/title/regenerate"},
		{"POST", "/session/ses%ZZ/title/regenerate"},
		{"POST", "/session/ses%5F123/title/regenerate"},
		{"POST", "/session/ses%5C123/title/regenerate"},
	}
	for _, test := range denied {
		if IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be denied", test.method, test.path)
		}
	}
}
