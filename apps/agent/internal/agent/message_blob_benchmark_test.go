package agent

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"

	"code-mirror/packages/protocol"
)

func BenchmarkMessageBlobRewriteFixture(b *testing.B) {
	name := os.Getenv("CODE_MIRROR_MESSAGE_FIXTURE")
	if name == "" {
		b.Skip("CODE_MIRROR_MESSAGE_FIXTURE is not set")
	}
	st, err := os.Stat(name)
	if err != nil {
		b.Fatal(err)
	}
	s := testStoreBenchmark(b)
	b.SetBytes(st.Size())
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		f, err := os.Open(name)
		if err != nil {
			b.Fatal(err)
		}
		r := newMessageArrayReader(f, s, "benchmark")
		if err = r.Begin(); err != nil {
			_ = f.Close()
			b.Fatal(err)
		}
		for {
			compact, generated, done, nextErr := r.Next()
			if nextErr != nil {
				_ = f.Close()
				b.Fatal(nextErr)
			}
			if done {
				break
			}
			if _, nextErr = bindAndCleanMessageBlobs(compact, generated, s, "benchmark", "benchmark", "", false); nextErr != nil {
				_ = f.Close()
				b.Fatal(nextErr)
			}
		}
		if err = f.Close(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkOpencodeProxyMessagePageFixture(b *testing.B) {
	name := os.Getenv("CODE_MIRROR_MESSAGE_FIXTURE")
	if name == "" {
		b.Skip("CODE_MIRROR_MESSAGE_FIXTURE is not set")
	}
	st, err := os.Stat(name)
	if err != nil {
		b.Fatal(err)
	}

	var upstreamCalls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/ses_1aa790546ffez111WL31nt49En/message" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Query().Get("limit") == "" {
			b.Errorf("upstream query=%q, want translated cmTail limit", r.URL.RawQuery)
		}
		upstreamCalls.Add(1)
		f, err := os.Open(name)
		if err != nil {
			b.Error(err)
			return
		}
		defer f.Close()
		http.ServeContent(w, r, name, st.ModTime(), f)
	}))
	defer upstream.Close()

	request := protocol.Envelope{
		Method:      http.MethodGet,
		Path:        "/session/ses_1aa790546ffez111WL31nt49En/message",
		Query:       "cmTail=30",
		ProjectPath: "benchmark-project",
	}
	resolve := func(string) (string, error) { return upstream.URL, nil }

	b.Run("Cold", func(b *testing.B) {
		b.SetBytes(st.Size())
		b.ReportAllocs()
		callsBefore := upstreamCalls.Load()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			b.StopTimer()
			store := testStoreBenchmark(b)
			proxy := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: resolve}
			b.StartTimer()
			response, err := proxy.Handle(context.Background(), request)
			b.StopTimer()
			if err != nil || !response.OK || response.Status != http.StatusOK {
				b.Fatalf("response status=%d ok=%v err=%v", response.Status, response.OK, err)
			}
			b.StartTimer()
		}
		b.StopTimer()
		if got := upstreamCalls.Load() - callsBefore; got != int64(b.N) {
			b.Fatalf("cold upstream calls=%d, want %d", got, b.N)
		}
	})

	b.Run("Warm", func(b *testing.B) {
		store := testStoreBenchmark(b)
		proxy := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: resolve}
		primed, err := proxy.Handle(context.Background(), request)
		if err != nil || !primed.OK || primed.Status != http.StatusOK {
			b.Fatalf("prime response status=%d ok=%v err=%v", primed.Status, primed.OK, err)
		}
		callsAfterPrime := upstreamCalls.Load()
		b.SetBytes(int64(len(primed.Body)))
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			response, err := proxy.Handle(context.Background(), request)
			if err != nil || !response.OK || response.Status != http.StatusOK {
				b.Fatalf("response status=%d ok=%v err=%v", response.Status, response.OK, err)
			}
			if !bytes.Equal(response.Body, primed.Body) {
				b.Fatal("warm response differs from primed response")
			}
		}
		b.StopTimer()
		if got := upstreamCalls.Load(); got != callsAfterPrime {
			b.Fatalf("upstream calls=%d after prime=%d", got, callsAfterPrime)
		}
	})
}

func testStoreBenchmark(b *testing.B) *MessageBlobStore {
	b.Helper()
	s, err := NewMessageBlobStore(b.TempDir(), 1<<30, 256<<10)
	if err != nil {
		b.Fatal(err)
	}
	return s
}
