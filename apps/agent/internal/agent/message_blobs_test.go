package agent

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMessageBlobStorePersistenceTupleAndRanges(t *testing.T) {
	s, err := NewMessageBlobStore(t.TempDir(), 1024, 4)
	if err != nil {
		t.Fatal(err)
	}
	id, n, err := s.PutObject(bytes.NewReader([]byte("abcdef")))
	if err != nil || n != 6 {
		t.Fatalf("put %s %d %v", id, n, err)
	}
	if err = s.Bind(messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "part", Field: "patch", Blob: id, Size: n}); err != nil {
		t.Fatal(err)
	}
	b, r, next, eof, err := s.Read(messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "part", Blob: id}, 0, 4)
	if err != nil || string(b) != "abcd" || next != 4 || eof || r.Field != "patch" {
		t.Fatalf("read %q %#v %d %v", b, r, next, eof)
	}
	if _, _, _, _, err = s.Read(messageBlobRef{Project: "other", Session: "s", Message: "m", Part: "part", Blob: id}, 0, 1); !os.IsNotExist(err) {
		t.Fatalf("tuple mismatch err=%v", err)
	}
	s2, err := NewMessageBlobStore(s.root, 1024, 4)
	if err != nil {
		t.Fatal(err)
	}
	b, _, _, eof, err = s2.Read(messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "part", Blob: id}, 4, 4)
	if err != nil || string(b) != "ef" || !eof {
		t.Fatalf("restart %q %v %v", b, err, eof)
	}
	var v map[string]any
	_ = json.Unmarshal([]byte(`{"encoding":"base64","dataBase64":"`+base64.StdEncoding.EncodeToString(b)+`"}`), &v)
}

func TestMessageBlobStoreDedupeAndInvalidRanges(t *testing.T) {
	s, _ := NewMessageBlobStore(filepath.Join(t.TempDir(), "store"), 6, 4)
	a, n, _ := s.PutObject(bytes.NewReader([]byte("same")))
	b, n2, _ := s.PutObject(bytes.NewReader([]byte("same")))
	if a != b || n != n2 {
		t.Fatal("dedupe failed")
	}
	if _, _, _, _, err := s.Read(messageBlobRef{Blob: a}, 0, 0); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func storeRef(id string, n int64, field string) messageBlobRef {
	return messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "part", Field: field, Blob: id, Size: n}
}

func TestMessageBlobStoreRestartModesCleanupAndExactRead(t *testing.T) {
	root := t.TempDir()
	s, err := NewMessageBlobStore(root, 100, 4)
	if err != nil {
		t.Fatal(err)
	}
	id, n, err := s.PutObject(strings.NewReader("abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(storeRef(id, n, "diff")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"candidate-old", "blob-old"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("junk"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "objects", "bad"), []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "refs", ".ref-temp"), []byte("temp"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "refs", "corrupt"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	s2, err := NewMessageBlobStore(root, 100, 4)
	if err != nil {
		t.Fatal(err)
	}
	b, saved, next, eof, err := s2.Read(storeRef(id, n, "diff"), 0, 4)
	if err != nil || string(b) != "abcd" || saved.Field != "diff" || next != 4 || eof {
		t.Fatalf("read=%q %#v %d %v %v", b, saved, next, eof, err)
	}
	for _, dir := range []string{root, filepath.Join(root, "objects"), filepath.Join(root, "refs")} {
		if mode := fileMode(t, dir); mode.Perm() != 0700 {
			t.Errorf("%s mode=%o", dir, mode.Perm())
		}
	}
	if fileMode(t, filepath.Join(root, "objects", id)).Perm() != 0600 {
		t.Error("object mode")
	}
	if fileMode(t, filepath.Join(root, "refs", refFile(storeRef(id, n, "diff")))).Perm() != 0600 {
		t.Error("ref mode")
	}
	for _, path := range []string{filepath.Join(root, "candidate-old"), filepath.Join(root, "blob-old"), filepath.Join(root, "objects", "bad"), filepath.Join(root, "refs", ".ref-temp"), filepath.Join(root, "refs", "corrupt")} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("not cleaned %s: %v", path, err)
		}
	}
}

func fileMode(t *testing.T, path string) os.FileMode {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return st.Mode()
}

func TestMessageBlobStoreTupleAndRangeMatrix(t *testing.T) {
	s := testStore(t, 4)
	id, n, err := s.PutObject(strings.NewReader("abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Bind(storeRef(id, n, "patch")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		ref      messageBlobRef
		off, lim int64
		missing  bool
	}{
		{"project", messageBlobRef{Project: "x", Session: "s", Message: "m", Part: "part", Blob: id}, 0, 1, true},
		{"session", messageBlobRef{Project: "p", Session: "x", Message: "m", Part: "part", Blob: id}, 0, 1, true},
		{"message", messageBlobRef{Project: "p", Session: "s", Message: "x", Part: "part", Blob: id}, 0, 1, true},
		{"part", messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "x", Blob: id}, 0, 1, true},
		{"blob", storeRef(strings.Repeat("a", 64), n, "patch"), 0, 1, true},
		{"end", storeRef(id, n, "patch"), n, 1, false},
		{"negative", storeRef(id, n, "patch"), -1, 1, true},
		{"zero", storeRef(id, n, "patch"), 0, 0, true},
		{"large", storeRef(id, n, "patch"), 0, maxBlobChunk + 1, true},
		{"past", storeRef(id, n, "patch"), n + 1, 1, true},
	} {
		b, _, next, eof, e := s.Read(tc.ref, tc.off, tc.lim)
		if tc.name == "end" {
			if e != nil || len(b) != 0 || next != n || !eof {
				t.Errorf("end: %q %d %v %v", b, next, eof, e)
			}
			continue
		}
		if tc.missing {
			if !errors.Is(e, errBlobNotFound) && tc.name != "negative" && tc.name != "zero" && tc.name != "large" && tc.name != "past" {
				t.Errorf("%s err=%v", tc.name, e)
			}
			if tc.name == "negative" || tc.name == "zero" || tc.name == "large" || tc.name == "past" {
				if !errors.Is(e, errInvalidBlobRange) {
					t.Errorf("%s range err=%v", tc.name, e)
				}
			}
		}
	}
}

func TestMessageBlobStoreDedupeQuotaAndDeterministicFields(t *testing.T) {
	s := testStore(t, 4)
	id, n, err := s.PutObject(strings.NewReader("same"))
	if err != nil {
		t.Fatal(err)
	}
	id2, _, err := s.PutObject(strings.NewReader("same"))
	if err != nil || id2 != id {
		t.Fatalf("dedupe %s %s %v", id, id2, err)
	}
	if len(s.objects) != 1 {
		t.Fatalf("objects=%d", len(s.objects))
	}
	ref := storeRef(id, n, "patch")
	ref.Field = "patch"
	other := ref
	other.Field = "diff"
	if err := s.BindBatch([]messageBlobRef{ref, other}); err != nil {
		t.Fatal(err)
	}
	if got := s.refs[tupleKey(ref)].Field; got != "diff" {
		t.Fatalf("field=%s", got)
	}
	for _, value := range []string{"aaaa", "bbbb", "cccc"} {
		if _, _, err := s.PutObject(strings.NewReader(value)); err != nil && !strings.Contains(err.Error(), "quota") {
			t.Fatal(err)
		}
	}
}

func TestMessageBlobStoreLRUTouchAndStartupQuota(t *testing.T) {
	root := t.TempDir()
	s, err := NewMessageBlobStore(root, 4, 4)
	if err != nil {
		t.Fatal(err)
	}
	a, an, _ := s.PutObject(strings.NewReader("aa"))
	_ = s.Bind(storeRef(a, an, "diff"))
	b, bn, _ := s.PutObject(strings.NewReader("bb"))
	_ = s.Bind(storeRef(b, bn, "diff"))
	base := time.Unix(100, 0)
	if err := os.Chtimes(filepath.Join(root, "objects", a), base, base); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(root, "objects", b), base.Add(time.Second), base.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, _, _, err := s.Read(storeRef(a, 2, "diff"), 0, 1); err != nil {
		t.Fatal(err)
	}
	c, cn, _ := s.PutObject(strings.NewReader("cc"))
	_ = s.Bind(storeRef(c, cn, "diff"))
	if _, _, _, _, err := s.Read(storeRef(a, 2, "diff"), 0, 1); err != nil {
		t.Fatalf("touched A missing: %v", err)
	}
	if _, _, _, _, err := s.Read(storeRef(b, 2, "diff"), 0, 1); !errors.Is(err, errBlobObjectMissing) {
		t.Fatalf("B survived: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "refs", refFile(storeRef(b, 2, "diff")))); err != nil {
		t.Fatalf("B tombstone missing: %v", err)
	}
	startupRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(startupRoot, "objects"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(startupRoot, "refs"), 0700); err != nil {
		t.Fatal(err)
	}
	values := []string{"old", "middle", "new"}
	ids := make([]string, len(values))
	for i, value := range values {
		sum := sha256.Sum256([]byte(value))
		ids[i] = hex.EncodeToString(sum[:])
		if err := os.WriteFile(filepath.Join(startupRoot, "objects", ids[i]), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		tm := base.Add(time.Duration(i) * time.Second)
		if err := os.Chtimes(filepath.Join(startupRoot, "objects", ids[i]), tm, tm); err != nil {
			t.Fatal(err)
		}
	}
	startup, err := NewMessageBlobStore(startupRoot, 6, 4)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := startup.objects[ids[0]]; ok {
		t.Fatal("startup oldest survived")
	}
	if _, ok := startup.objects[ids[2]]; !ok {
		t.Fatal("startup newest missing")
	}
}

func TestMessageBlobStoreCommitRepairsWrongDestination(t *testing.T) {
	s := testStore(t, 4)
	data := []byte("repair me")
	sum := sha256.Sum256(data)
	id := hex.EncodeToString(sum[:])
	path := filepath.Join(s.root, "candidate-repair")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.root, "objects", id), []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.commitCandidate(path, id, int64(len(data))); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(s.root, "objects", id))
	if err != nil || string(got) != string(data) {
		t.Fatalf("repaired=%q err=%v", got, err)
	}
}

func TestMessageBlobStoreBindBatchValidatesBeforeMutation(t *testing.T) {
	s := testStore(t, 4)
	id, n, err := s.PutObject(strings.NewReader("batch"))
	if err != nil {
		t.Fatal(err)
	}
	good := storeRef(id, n, "diff")
	bad := good
	bad.Blob = strings.Repeat("f", 64)
	if err := s.BindBatch([]messageBlobRef{good, bad}); err == nil {
		t.Fatal("accepted invalid batch")
	}
	if len(s.refs) != 0 {
		t.Fatal("batch partially mutated")
	}
	if _, _, _, _, err := s.Read(good, 0, 1); !errors.Is(err, errBlobNotFound) {
		t.Fatalf("ref persisted: %v", err)
	}
}

func TestMessageBlobStoreConcurrentPutBindRead(t *testing.T) {
	s := testStore(t, 4)
	var wg sync.WaitGroup
	var mu sync.Mutex
	ids := []string{}
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id, n, err := s.PutObject(strings.NewReader(fmt.Sprintf("value-%d", i%3)))
			if err == nil {
				mu.Lock()
				ids = append(ids, id)
				mu.Unlock()
				_ = s.Bind(storeRef(id, n, "diff"))
				_, _, _, _, _ = s.Read(storeRef(id, n, "diff"), 0, 1)
			}
		}(i)
	}
	wg.Wait()
	for id, obj := range s.objects {
		if id == "" || obj.Size < 0 {
			t.Fatalf("zombie object %#v", obj)
		}
	}
	if len(ids) == 0 {
		t.Fatal("no concurrent puts succeeded")
	}
}

func TestMessageBlobStoreReferenceTombstoneQuotas(t *testing.T) {
	root := t.TempDir()
	s, err := NewMessageBlobStore(root, 1<<20, 4)
	if err != nil {
		t.Fatal(err)
	}
	s.maxRefs = 3
	id, n, err := s.PutObject(strings.NewReader("shared"))
	if err != nil {
		t.Fatal(err)
	}
	refs := make([]messageBlobRef, 5)
	for i := range refs {
		refs[i] = messageBlobRef{Project: "p", Session: "s", Message: fmt.Sprintf("m%d", i), Part: "part", Field: "diff", Blob: id, Size: n}
	}
	if err := s.BindBatch(refs); err != nil {
		t.Fatal(err)
	}
	if len(s.refs) != 3 || len(s.objects) != 1 {
		t.Fatalf("refs=%d objects=%d", len(s.refs), len(s.objects))
	}
	if _, _, _, _, err := s.Read(refs[0], 0, 1); !errors.Is(err, errBlobNotFound) {
		t.Fatalf("old ref authorized: %v", err)
	}
	if _, _, _, _, err := s.Read(refs[4], 0, 1); err != nil {
		t.Fatalf("new ref missing: %v", err)
	}
	s.maxRefs = 100
	s.maxRefBytes = 1
	if err := s.Bind(refs[4]); err != nil {
		t.Fatal(err)
	}
	if len(s.refs) != 0 {
		t.Fatalf("byte quota refs=%d", len(s.refs))
	}
	// Refs remain valid tombstones after object deletion and survive restart.
	s.maxRefBytes = 1 << 20
	if err := s.Bind(refs[2]); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "objects", id)); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	delete(s.objects, id)
	s.mu.Unlock()
	s2, err := NewMessageBlobStore(root, 1<<20, 4)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s2.refs[tupleKey(refs[2])]; !ok {
		t.Fatal("tombstone not loaded")
	}
	if _, _, _, _, err := s2.Read(refs[2], 0, 1); !errors.Is(err, errBlobObjectMissing) {
		t.Fatalf("tombstone read=%v", err)
	}
}

func TestMessageBlobStoreTouchRefPreservesAuthorizedTombstone(t *testing.T) {
	s := testStore(t, 4)
	s.maxRefs = 2
	id, n, err := s.PutObject(strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	a := storeRef(id, n, "diff")
	a.Message = "a"
	b := a
	b.Message = "b"
	c := a
	c.Message = "c"
	if err := s.BindBatch([]messageBlobRef{a, b}); err != nil {
		t.Fatal(err)
	}
	if err := s.TouchRef(a); err != nil {
		t.Fatal(err)
	}
	if err := s.Bind(c); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.refs[tupleKey(a)]; !ok {
		t.Fatal("touched ref evicted")
	}
	if _, ok := s.refs[tupleKey(b)]; ok {
		t.Fatal("untouched ref survived")
	}
}

func TestMessageBlobStoreRejectsUnsafeAndWrongNamedRefs(t *testing.T) {
	s := testStore(t, 4)
	id, n, err := s.PutObject(strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	bad := storeRef(id, n, "diff")
	bad.Session = "bad/slash"
	if err := s.Bind(bad); !errors.Is(err, errBlobNotFound) {
		t.Fatalf("unsafe bind=%v", err)
	}
	good := storeRef(id, n, "diff")
	data, _ := json.Marshal(good)
	if err := os.WriteFile(filepath.Join(s.root, "refs", "wrong-name"), data, 0600); err != nil {
		t.Fatal(err)
	}
	s2, err := NewMessageBlobStore(s.root, 1<<20, 4)
	if err != nil {
		t.Fatal(err)
	}
	if len(s2.refs) != 0 {
		t.Fatalf("wrong name accepted: %d", len(s2.refs))
	}
	if _, err := os.Stat(filepath.Join(s.root, "refs", "wrong-name")); !os.IsNotExist(err) {
		t.Fatalf("wrong ref remains: %v", err)
	}
}

func TestMessageBlobStoreStartupRejectsSameSizeCorruption(t *testing.T) {
	root := t.TempDir()
	s, err := NewMessageBlobStore(root, 1<<20, 4)
	if err != nil {
		t.Fatal(err)
	}
	id, n, err := s.PutObject(strings.NewReader("original"))
	if err != nil {
		t.Fatal(err)
	}
	ref := storeRef(id, n, "diff")
	if err := s.Bind(ref); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "objects", id), []byte("corrupt!"), 0600); err != nil {
		t.Fatal(err)
	}
	s2, err := NewMessageBlobStore(root, 1<<20, 4)
	if err != nil {
		t.Fatal(err)
	}
	if o, ok := s2.objects[id]; !ok || o.Verified {
		t.Fatal("corrupt object should be indexed as unverified")
	}
	if _, ok := s2.refs[tupleKey(ref)]; !ok {
		t.Fatal("authorized tombstone lost")
	}
	if _, _, _, _, err := s2.Read(ref, 0, 1); !errors.Is(err, errBlobObjectMissing) {
		t.Fatalf("read=%v", err)
	}
}
