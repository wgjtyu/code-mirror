package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

type chunkReader struct {
	data []byte
	n    int
}

type cancelAfterFirstRead struct {
	data   []byte
	cancel context.CancelFunc
	first  bool
}

func (r *cancelAfterFirstRead) Read(p []byte) (int, error) {
	if r.first {
		return 0, io.EOF
	}
	r.first = true
	n := copy(p, r.data)
	r.cancel()
	return n, nil
}

func (r *chunkReader) Read(p []byte) (int, error) {
	if r.n == len(r.data) {
		return 0, io.EOF
	}
	n := copy(p, r.data[r.n:r.n+minInt(len(p), 97)])
	r.n += n
	return n, nil
}
func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func testStore(t *testing.T, threshold int64) *MessageBlobStore {
	t.Helper()
	s, err := NewMessageBlobStore(t.TempDir(), 1<<30, threshold)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func decodeObject(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestMessageBlobRewriteSmallEscapingIsExact(t *testing.T) {
	s := testStore(t, 1<<20)
	want := "line\n tab\t quote\" slash\\ BMP: \u263A emoji: 😀"
	raw := fmt.Sprintf(`{"diff":%q,"id":"after"}`, want)
	out, _, err := rewriteMessageBlobs([]byte(raw), s, "p")
	if err != nil {
		t.Fatal(err)
	}
	v := decodeObject(t, out)
	if v["diff"] != want || v["id"] != "after" {
		t.Fatalf("decoded fields: %#v", v)
	}
}

func TestMessageBlobRewriteNestedDescriptorsAndObjects(t *testing.T) {
	s := testStore(t, 4)
	raw := `{"info":{"id":"m"},"parts":[{"id":"p","metadata":{"diff":"12345"},"files":[{"patch":"abcdef"}]}]}`
	out, generated, err := rewriteMessageBlobs([]byte(raw), s, "proj")
	if err != nil {
		t.Fatal(err)
	}
	if len(generated) != 2 {
		t.Fatalf("generated=%d", len(generated))
	}
	v := decodeObject(t, out)
	parts := v["parts"].([]any)
	part := parts[0].(map[string]any)
	diff := part["metadata"].(map[string]any)["diff"].(map[string]any)
	patch := part["files"].([]any)[0].(map[string]any)["patch"].(map[string]any)
	if diff["field"] != "diff" || patch["field"] != "patch" || diff["_cmToken"] == patch["_cmToken"] {
		t.Fatalf("descriptors=%#v %#v", diff, patch)
	}
	for _, x := range []struct {
		d    map[string]any
		want string
	}{{diff, "12345"}, {patch, "abcdef"}} {
		id := x.d["blobID"].(string)
		got, err := os.ReadFile(filepath.Join(s.root, "objects", id))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != x.want {
			t.Fatalf("blob=%q want %q", got, x.want)
		}
	}
}

func TestMessageBlobRewriteCandidateThresholdBoundary(t *testing.T) {
	for _, tc := range []struct {
		size      int
		generated bool
	}{{4, false}, {5, true}} {
		s := testStore(t, 5)
		raw := fmt.Sprintf(`{"diff":"%s"}`, strings.Repeat("x", tc.size))
		out, g, err := rewriteMessageBlobs([]byte(raw), s, "p")
		if err != nil {
			t.Fatal(err)
		}
		if (len(g) != 0) != tc.generated {
			t.Fatalf("size=%d generated=%d", tc.size, len(g))
		}
		if !json.Valid(out) {
			t.Fatalf("invalid output: %s", out)
		}
	}
}

func TestMessageBlobRewriteLargeCandidateAndCompactLimit(t *testing.T) {
	data := strings.Repeat("a", 64<<10)
	s := testStore(t, 1<<10)
	p := newMessageJSONParser(bytes.NewReader([]byte(fmt.Sprintf(`{"diff":"%s"}`, data))), s, "p")
	p.compactLimit = 1 << 20
	out, g, err := p.message()
	if err != nil || len(g) != 1 || !json.Valid(out) {
		t.Fatalf("large candidate: %v %d", err, len(g))
	}
	p = newMessageJSONParser(bytes.NewReader([]byte(fmt.Sprintf(`{"output":"%s"}`, data))), s, "p")
	p.compactLimit = 1 << 10
	_, _, err = p.message()
	if !errors.Is(err, errCompactMessageLimit) {
		t.Fatalf("ordinary output error=%v", err)
	}
}

func TestMessageBlobCandidateSurrogateDecodesStoredEmoji(t *testing.T) {
	s := testStore(t, 4)
	raw := `{"info":{"id":"m"},"parts":[{"id":"p","patch":"\uD83D\uDE00-emoji"}]}`
	out, generated, err := rewriteMessageBlobs([]byte(raw), s, "p")
	if err != nil {
		t.Fatal(err)
	}
	if len(generated) != 1 || !json.Valid(out) {
		t.Fatalf("out=%s generated=%d", out, len(generated))
	}
	for _, g := range generated {
		b, err := os.ReadFile(filepath.Join(s.root, "objects", g.Ref.Blob))
		if err != nil {
			t.Fatal(err)
		}
		if string(b) != "😀-emoji" {
			t.Fatalf("stored=%q", b)
		}
	}
}

func TestMessageBlobCandidateMaxSizeStopsStreaming(t *testing.T) {
	s := testStore(t, 4)
	s.maxSize = 16
	p := newMessageJSONParser(strings.NewReader(fmt.Sprintf(`{"patch":"%s"}`, strings.Repeat("x", 100))), s, "p")
	_, _, err := p.message()
	if !errors.Is(err, errBlobCandidateLimit) {
		t.Fatalf("error=%v", err)
	}
	entries, err := os.ReadDir(s.root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "candidate-") {
			t.Fatalf("candidate remains: %s", entry.Name())
		}
	}
	objects, err := os.ReadDir(filepath.Join(s.root, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	if len(objects) != 0 {
		t.Fatalf("objects=%d", len(objects))
	}
}

func TestMessageBlobParserBoundsKeysAndNesting(t *testing.T) {
	s := testStore(t, 4)
	if _, _, err := rewriteMessageBlobs([]byte(`{"`+strings.Repeat("k", 4097)+`":1}`), s, "p"); !errors.Is(err, errObjectKeyLimit) {
		t.Fatalf("key error=%v", err)
	}
	makeNested := func(n int) []byte {
		b := []byte("0")
		for i := 0; i < n; i++ {
			b = append(append([]byte{'['}, b...), ']')
		}
		return b
	}
	if _, _, err := rewriteMessageBlobs(makeNested(maxJSONNestingDepth), s, "p"); err != nil {
		t.Fatalf("allowed depth=%v", err)
	}
	if _, _, err := rewriteMessageBlobs(makeNested(maxJSONNestingDepth+1), s, "p"); err == nil {
		t.Fatal("accepted excessive depth")
	}
}

func TestMessageJSONNumbers(t *testing.T) {
	for _, n := range []string{"0", "-0", "-1", "1.25", "1e9", "1E-9", strings.Repeat("9", 200)} {
		if !jsonNumber([]byte(n)) {
			t.Errorf("valid number rejected: %s", n)
		}
	}
	for _, n := range []string{"01", "+1", "1.", ".1", "1e", "NaN", "Infinity", "--1"} {
		if jsonNumber([]byte(n)) {
			t.Errorf("invalid number accepted: %s", n)
		}
	}
}

func TestMessageBlobRewriteMalformedAndValidStrings(t *testing.T) {
	valid := []string{`{"a":"é"}`, `{"\u0061":"ok"}`, `{"a":"\uD83D\uDE00"}`, `{"a":"\uE000"}`}
	for _, raw := range valid {
		if _, _, err := rewriteMessageBlobs([]byte(raw), testStore(t, 100), "p"); err != nil {
			t.Errorf("valid %s: %v", raw, err)
		}
	}
	bad := []string{"{\"a\":\"\x01\"}", `{"a":"\xff"}`, `{"a":"\q"}`, `{"a":"\uD800"}`, `{"a":"\uDC00"}`, `{"a":"\uD800x"}`, `{"a":"\uD800\u0041"}`, `{"a":"\uD800x\uDC00"}`}
	for _, raw := range bad {
		if _, _, err := rewriteMessageBlobs([]byte(raw), testStore(t, 100), "p"); err == nil {
			t.Errorf("malformed accepted: %q", raw)
		}
	}
}

func TestMessageBlobLiteralTokenLimit(t *testing.T) {
	if _, _, err := rewriteMessageBlobs([]byte(`{"n":`+strings.Repeat("1", 257)+`}`), testStore(t, 1000), "p"); err == nil {
		t.Fatal("accepted oversized literal")
	}
}

func TestMessageBlobRewriteRejectsTrailingSyntax(t *testing.T) {
	for _, raw := range []string{`{"a":[1,]}`, `{"a":{"b":1,}}`, `{"a":1} garbage`, `[1,]`} {
		if _, _, err := rewriteMessageBlobs([]byte(raw), testStore(t, 100), "p"); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
}

func TestMessageArrayReaderGeneratedIsolationAndFinish(t *testing.T) {
	s := testStore(t, 4)
	r := newMessageArrayReader(strings.NewReader(`[{"id":1},{"diff":"12345"},{"id":3}]`), s, "p")
	if err := r.Begin(); err != nil {
		t.Fatal(err)
	}
	counts := []int{}
	for {
		_, g, done, err := r.Next()
		if err != nil {
			t.Fatal(err)
		}
		if done {
			break
		}
		counts = append(counts, len(g))
	}
	if fmt.Sprint(counts) != "[0 1 0]" {
		t.Fatalf("counts=%v", counts)
	}
	_, _, done, err := r.Next()
	if err != nil || !done {
		t.Fatalf("done=%v err=%v", done, err)
	}
	for _, raw := range []string{`[{}] garbage`, `[{},]`} {
		r = newMessageArrayReader(strings.NewReader(raw), s, "p")
		if err := r.Begin(); err != nil {
			t.Fatal(err)
		}
		for {
			_, _, done, err = r.Next()
			if err != nil {
				break
			}
			if done {
				break
			}
		}
		if err == nil {
			t.Errorf("accepted array root %q", raw)
		}
	}
}

func TestMessageBlobPreviewIsBoundedUTF8(t *testing.T) {
	s := testStore(t, 4)
	data := strings.Repeat("😀", 1000)
	out, _, err := rewriteMessageBlobs([]byte(fmt.Sprintf(`{"diff":"%s"}`, data)), s, "p")
	if err != nil {
		t.Fatal(err)
	}
	d := decodeObject(t, out)["diff"].(map[string]any)
	preview := d["preview"].(string)
	if len(preview) > 512 || !utf8.ValidString(preview) || !strings.HasSuffix(preview, "😀") {
		t.Fatalf("preview length=%d valid=%v", len(preview), utf8.ValidString(preview))
	}
}

func TestMessageBlobRewriteBulkSpanAcrossRefill(t *testing.T) {
	s := testStore(t, 1024)
	value := strings.Repeat("a", 256<<10) + `"\\` + strings.Repeat("b", 256<<10)
	raw := []byte(`{"diff":` + fmt.Sprintf("%q", value) + `}`)
	out, generated, err := rewriteMessageBlobs(raw, s, "p")
	if err != nil || len(generated) != 1 {
		t.Fatalf("rewrite=%v generated=%d", err, len(generated))
	}
	for _, g := range generated {
		b, err := os.ReadFile(filepath.Join(s.root, "objects", g.Ref.Blob))
		if err != nil || string(b) != value {
			t.Fatalf("blob=%v len=%d", err, len(b))
		}
	}
	_ = out
}

func TestMessageBlobRewriteContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	p := newMessageJSONParserContext(ctx, strings.NewReader(`{"diff":"x"}`), testStore(t, 4), "p")
	if _, _, err := p.message(); !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v", err)
	}
}

func TestMessageBlobRewriteMidStreamCancellationCleansSpill(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	s := testStore(t, 4)
	data := []byte(`{"diff":"` + strings.Repeat("x", 256<<10) + `"}`)
	p := newMessageJSONParserContext(ctx, &cancelAfterFirstRead{data: data, cancel: cancel}, s, "p")
	if _, _, err := p.message(); !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v", err)
	}
	entries, err := os.ReadDir(s.root)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "candidate-") {
			t.Fatalf("candidate remains: %s", entry.Name())
		}
	}
}

func TestMessageBlobRewriteEscapesAndUTF8AcrossRefill(t *testing.T) {
	s := testStore(t, 4)
	value := strings.Repeat("q", 256<<10-8) + `\"` + strings.Repeat("r", 3) + "😀" + "tail"
	raw := []byte(`{"patch":` + fmt.Sprintf("%q", value) + `}`)
	_, generated, err := rewriteMessageBlobs(raw, s, "p")
	if err != nil || len(generated) != 1 {
		t.Fatalf("rewrite=%v generated=%d", err, len(generated))
	}
	for _, g := range generated {
		got, err := os.ReadFile(filepath.Join(s.root, "objects", g.Ref.Blob))
		if err != nil || string(got) != value {
			t.Fatalf("got=%q err=%v", got, err)
		}
	}
}

func TestMessageBlobPreviewStopsWritingAfterLimit(t *testing.T) {
	p := &utf8Preview{n: 512}
	data := bytes.Repeat([]byte("x"), 1<<20)
	if n, err := p.Write(data); err != nil || n != len(data) || p.b.Len() != 512 {
		t.Fatalf("n=%d err=%v len=%d", n, err, p.b.Len())
	}
	before := p.b.Len()
	_, _ = p.Write(data)
	if p.b.Len() != before {
		t.Fatal("preview grew")
	}
}
