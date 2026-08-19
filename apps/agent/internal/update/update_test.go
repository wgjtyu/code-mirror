package update

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"testing"
)

func TestCheckFindsPlatformUpdate(t *testing.T) {
	platform := runtime.GOOS + "_" + runtime.GOARCH
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprintf(w, `{"version":"next","downloadUrl":{"%s":"https://example.com/agent"},"sha1":{"%s":"abc"},"incremental":{}}`, platform, platform)
	}))
	defer server.Close()

	service := NewService()
	found, err := service.Check(context.Background(), server.URL, "current")
	if err != nil {
		t.Fatalf("check update: %v", err)
	}
	if !found {
		t.Fatal("expected update to be found")
	}
}

func TestCheckIgnoresOlderVersion(t *testing.T) {
	platform := runtime.GOOS + "_" + runtime.GOARCH
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = fmt.Fprintf(w, `{"version":"20260101_abcdef","downloadUrl":{"%s":"https://example.com/agent"},"sha1":{"%s":"abc"}}`, platform, platform)
	}))
	defer server.Close()

	found, err := NewService().Check(context.Background(), server.URL, "20260201_abcdef")
	if err != nil {
		t.Fatalf("check update: %v", err)
	}
	if found {
		t.Fatal("did not expect a downgrade to be offered")
	}
}

func TestFileSha1(t *testing.T) {
	path := t.TempDir() + "/file"
	content := []byte("agent")
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatal(err)
	}
	actual, err := fileSha1(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha1.Sum(content)
	if actual != hex.EncodeToString(hash[:]) {
		t.Fatalf("unexpected sha1 %s", actual)
	}
}
