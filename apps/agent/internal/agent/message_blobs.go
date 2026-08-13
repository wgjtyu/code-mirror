package agent

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	messageBlobType              = "code-mirror-message-blob-v1"
	defaultBlobThreshold   int64 = 256 << 10
	defaultBlobChunk       int64 = 256 << 10
	maxBlobChunk           int64 = 1 << 20
	defaultBlobQuota       int64 = 2 << 30
	defaultBlobSourceLimit int64 = 4 << 30
	defaultBlobMaxSize     int64 = 2 << 30
	defaultBlobMaxRefs           = 100000
	defaultBlobMaxRefBytes int64 = 128 << 20
)

var errBlobNotFound = os.ErrNotExist
var errBlobObjectMissing = errors.New("message blob object missing")
var errInvalidBlobRange = errors.New("invalid blob range")
var blobIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type messageBlobRef struct {
	Project, Session, Message, Part, Field, Blob string
	Size                                         int64
}
type blobObject struct {
	ID         string `json:"id"`
	Size       int64  `json:"size"`
	LastAccess int64  `json:"lastAccess"`
	Verified   bool   `json:"-"`
}
type MessageBlobStore struct {
	root                                          string
	quota, threshold, chunk, maxSize, maxRefBytes int64
	maxRefs                                       int
	mu                                            sync.Mutex
	refs                                          map[string]messageBlobRef
	objects                                       map[string]blobObject
}

func (s *MessageBlobStore) HasRefs(refs []messageBlobRef) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range refs {
		saved, ok := s.refs[tupleKey(r)]
		if !ok || saved != r {
			return false
		}
	}
	return true
}

func NewMessageBlobStore(root string, quota, chunk int64) (*MessageBlobStore, error) {
	if root == "" {
		d, e := os.UserConfigDir()
		if e != nil {
			return nil, e
		}
		root = filepath.Join(d, "code-mirror-agent", "message-blobs")
	}
	if quota <= 0 {
		quota = defaultBlobQuota
	}
	if chunk <= 0 {
		chunk = defaultBlobChunk
	}
	if chunk > maxBlobChunk {
		chunk = maxBlobChunk
	}
	s := &MessageBlobStore{root: root, quota: quota, threshold: chunk, chunk: maxBlobChunk, maxSize: defaultBlobMaxSize, maxRefs: defaultBlobMaxRefs, maxRefBytes: defaultBlobMaxRefBytes, refs: map[string]messageBlobRef{}, objects: map[string]blobObject{}}
	if e := os.MkdirAll(root, 0700); e != nil {
		return nil, e
	}
	if e := os.Chmod(root, 0700); e != nil {
		return nil, e
	}
	if e := os.MkdirAll(filepath.Join(root, "objects"), 0700); e != nil {
		return nil, e
	}
	if e := os.MkdirAll(filepath.Join(root, "refs"), 0700); e != nil {
		return nil, e
	}
	if e := os.Chmod(filepath.Join(root, "objects"), 0700); e != nil {
		return nil, e
	}
	if e := os.Chmod(filepath.Join(root, "refs"), 0700); e != nil {
		return nil, e
	}
	return s, s.load()
}

// commitCandidate adopts a parser-owned file without copying its contents.
func (s *MessageBlobStore) commitCandidate(path, hash string, size int64) (string, int64, error) {
	if !validBlobID(hash) || size < 0 || size > s.maxSize {
		return "", 0, fmt.Errorf("invalid blob candidate")
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() != size {
		return "", 0, fmt.Errorf("invalid blob candidate: %w", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	dst := filepath.Join(s.root, "objects", hash)
	dstSt, dstErr := os.Stat(dst)
	validDst := dstErr == nil && dstSt.Mode().IsRegular() && dstSt.Size() == size
	if validDst {
		o, indexed := s.objects[hash]
		validDst = indexed && o.Size == size && o.Verified
		if !validDst {
			validDst = s.verifyObjectLocked(hash, size)
		}
	}
	if !validDst {
		if err := os.Rename(path, dst); err != nil {
			return "", 0, err
		}
		if err := syncDir(filepath.Join(s.root, "objects")); err != nil {
			return "", 0, err
		}
	} else if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return "", 0, err
	}
	if err := os.Chmod(dst, 0600); err != nil {
		return "", 0, err
	}
	st, err = os.Stat(dst)
	if err != nil || !st.Mode().IsRegular() || st.Size() != size {
		return "", 0, fmt.Errorf("invalid committed blob")
	}
	now := time.Now()
	if err := os.Chtimes(dst, now, now); err != nil {
		return "", 0, err
	}
	s.objects[hash] = blobObject{ID: hash, Size: size, LastAccess: now.UnixNano(), Verified: true}
	if err := s.evictLocked(); err != nil {
		return "", 0, err
	}
	if _, ok := s.objects[hash]; !ok {
		return "", 0, fmt.Errorf("blob quota exceeded")
	}
	return hash, size, nil
}
func validBlobID(v string) bool { return blobIDPattern.MatchString(v) }
func validRef(r messageBlobRef) bool {
	return r.Project != "" && len(r.Project) <= 16<<10 && r.Session != "" && len(r.Session) <= 256 && safeMessageSegment(r.Session) && r.Message != "" && len(r.Message) <= 256 && safeMessageSegment(r.Message) && r.Part != "" && len(r.Part) <= 256 && safeMessageSegment(r.Part) && (r.Field == "diff" || r.Field == "patch" || r.Field == "patchText") && validBlobID(r.Blob) && r.Size > 0 && r.Size <= defaultBlobMaxSize
}
func tupleKey(r messageBlobRef) string {
	return strings.Join([]string{r.Project, r.Session, r.Message, r.Part, r.Blob}, "\x00")
}
func refFile(r messageBlobRef) string {
	h := sha256.Sum256([]byte(tupleKey(r)))
	return hex.EncodeToString(h[:])
}
func (s *MessageBlobStore) load() error {
	for _, pattern := range []string{"candidate-*", "blob-*"} {
		entries, err := filepath.Glob(filepath.Join(s.root, pattern))
		if err != nil {
			return err
		}
		for _, path := range entries {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
		}
	}
	entries, e := os.ReadDir(filepath.Join(s.root, "objects"))
	if e != nil {
		return e
	}
	for _, x := range entries {
		path := filepath.Join(s.root, "objects", x.Name())
		if !validBlobID(x.Name()) {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
			continue
		}
		st, e := x.Info()
		if e != nil {
			return e
		}
		if !st.Mode().IsRegular() || st.Size() < 0 {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
			continue
		}
		if err := os.Chmod(path, 0600); err != nil {
			return err
		}
		s.objects[x.Name()] = blobObject{ID: x.Name(), Size: st.Size(), LastAccess: st.ModTime().UnixNano()}
	}
	entries, e = os.ReadDir(filepath.Join(s.root, "refs"))
	if e != nil {
		return e
	}
	for _, x := range entries {
		path := filepath.Join(s.root, "refs", x.Name())
		if strings.HasPrefix(x.Name(), ".ref-") || strings.Contains(x.Name(), "tmp") {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
			continue
		}
		if err := os.Chmod(path, 0600); err != nil {
			if removeErr := os.Remove(path); removeErr != nil {
				return err
			}
			continue
		}
		b, e := os.ReadFile(path)
		var r messageBlobRef
		if e != nil || json.Unmarshal(b, &r) != nil || !validRef(r) || x.Name() != refFile(r) {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
			continue
		}
		s.refs[tupleKey(r)] = r
	}
	if err := s.evictLocked(); err != nil {
		return err
	}
	return s.evictRefsLocked()
}
func (s *MessageBlobStore) verifyObjectLocked(id string, size int64) bool {
	o, ok := s.objects[id]
	if !ok || o.Size != size {
		return false
	}
	f, err := os.Open(filepath.Join(s.root, "objects", id))
	if err != nil {
		return false
	}
	h := sha256.New()
	_, err = io.Copy(h, f)
	closeErr := f.Close()
	if err != nil || closeErr != nil || hex.EncodeToString(h.Sum(nil)) != id {
		_ = os.Remove(filepath.Join(s.root, "objects", id))
		delete(s.objects, id)
		return false
	}
	o.Verified = true
	s.objects[id] = o
	return true
}

func (s *MessageBlobStore) TouchRef(r messageBlobRef) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.refs[tupleKey(r)]; !ok {
		return errBlobNotFound
	}
	now := time.Now()
	return os.Chtimes(filepath.Join(s.root, "refs", refFile(r)), now, now)
}
func (s *MessageBlobStore) persistRef(r messageBlobRef, syncDirectory bool) error {
	b, e := json.Marshal(r)
	if e != nil {
		return e
	}
	f, e := os.CreateTemp(filepath.Join(s.root, "refs"), ".ref-")
	if e != nil {
		return e
	}
	n := f.Name()
	defer os.Remove(n)
	if _, e = f.Write(b); e == nil {
		e = f.Chmod(0600)
	}
	if e == nil {
		e = f.Sync()
	}
	if ce := f.Close(); e == nil {
		e = ce
	}
	if e != nil {
		return e
	}
	if e = os.Rename(n, filepath.Join(s.root, "refs", refFile(r))); e != nil {
		return e
	}
	if syncDirectory {
		return syncDir(filepath.Join(s.root, "refs"))
	}
	return nil
}
func syncDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
func (s *MessageBlobStore) Put(r io.Reader, ref messageBlobRef) (string, int64, error) {
	f, e := os.CreateTemp(s.root, "candidate-")
	if e != nil {
		return "", 0, e
	}
	name := f.Name()
	defer os.Remove(name)
	h := sha256.New()
	n, e := io.CopyN(io.MultiWriter(f, h), r, s.maxSize+1)
	if e == io.EOF {
		e = nil
	}
	if e != nil {
		f.Close()
		return "", 0, e
	}
	if n > s.maxSize {
		f.Close()
		return "", 0, fmt.Errorf("blob exceeds maximum size")
	}
	if e = f.Close(); e != nil {
		return "", 0, e
	}
	id := hex.EncodeToString(h.Sum(nil))
	if _, _, e = s.commitCandidate(name, id, n); e != nil {
		return "", 0, e
	}
	if ref.Project != "" && ref.Session != "" && ref.Message != "" && ref.Part != "" {
		ref.Blob = id
		ref.Size = n
		if e = s.Bind(ref); e != nil {
			return "", 0, e
		}
	}
	return id, n, nil
}
func (s *MessageBlobStore) PutObject(r io.Reader) (string, int64, error) {
	return s.Put(r, messageBlobRef{})
}
func (s *MessageBlobStore) Bind(r messageBlobRef) error {
	return s.BindBatch([]messageBlobRef{r})
}
func (s *MessageBlobStore) BindBatch(refs []messageBlobRef) error {
	chosen := map[string]messageBlobRef{}
	for _, r := range refs {
		if !validRef(r) {
			return errBlobNotFound
		}
		key := tupleKey(r)
		if old, ok := chosen[key]; !ok || r.Field < old.Field {
			chosen[key] = r
		}
	}
	ordered := make([]messageBlobRef, 0, len(chosen))
	for _, r := range chosen {
		ordered = append(ordered, r)
	}
	sort.Slice(ordered, func(i, j int) bool { return tupleKey(ordered[i]) < tupleKey(ordered[j]) })
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range ordered {
		o, ok := s.objects[r.Blob]
		if !ok || o.Size != r.Size {
			return errBlobNotFound
		}
		st, err := os.Stat(filepath.Join(s.root, "objects", r.Blob))
		if err != nil || !st.Mode().IsRegular() || st.Size() != r.Size {
			return errBlobNotFound
		}
	}
	for _, r := range ordered {
		if old, ok := s.refs[tupleKey(r)]; ok && old.Field < r.Field {
			r.Field = old.Field
		}
		if err := s.persistRef(r, false); err != nil {
			return err
		}
	}
	if len(ordered) > 0 {
		if err := syncDir(filepath.Join(s.root, "refs")); err != nil {
			return err
		}
	}
	for i, r := range ordered {
		if old, ok := s.refs[tupleKey(r)]; ok && old.Field < r.Field {
			ordered[i].Field = old.Field
		}
	}
	for _, r := range ordered {
		s.refs[tupleKey(r)] = r
	}
	return s.evictRefsLocked()
}
func (s *MessageBlobStore) Read(r messageBlobRef, off, lim int64) ([]byte, messageBlobRef, int64, bool, error) {
	s.mu.Lock()
	saved, ok := s.refs[tupleKey(r)]
	o := s.objects[r.Blob]
	if !ok || saved.Blob != r.Blob {
		s.mu.Unlock()
		return nil, messageBlobRef{}, 0, false, errBlobNotFound
	}
	if off < 0 || lim <= 0 || lim > s.chunk || off > saved.Size {
		s.mu.Unlock()
		return nil, messageBlobRef{}, 0, false, errInvalidBlobRange
	}
	if o.Size != saved.Size {
		s.mu.Unlock()
		return nil, messageBlobRef{}, 0, false, errBlobObjectMissing
	}
	if !o.Verified && !s.verifyObjectLocked(saved.Blob, saved.Size) {
		s.mu.Unlock()
		return nil, messageBlobRef{}, 0, false, errBlobObjectMissing
	}
	f, e := os.Open(filepath.Join(s.root, "objects", saved.Blob))
	s.mu.Unlock()
	if e != nil {
		return nil, messageBlobRef{}, 0, false, errBlobObjectMissing
	}
	defer f.Close()
	if _, e = f.Seek(off, 0); e != nil {
		return nil, messageBlobRef{}, 0, false, e
	}
	if off == saved.Size {
		_ = f.Close()
		now := time.Now()
		if e = os.Chtimes(filepath.Join(s.root, "objects", saved.Blob), now, now); e != nil {
			return nil, messageBlobRef{}, 0, false, e
		}
		s.mu.Lock()
		if o, ok = s.objects[saved.Blob]; ok && o.Size == saved.Size {
			o.LastAccess = now.UnixNano()
			s.objects[saved.Blob] = o
		}
		s.mu.Unlock()
		_ = os.Chtimes(filepath.Join(s.root, "refs", refFile(saved)), now, now)
		return []byte{}, saved, off, true, nil
	}
	b := make([]byte, lim)
	n, e := io.ReadFull(f, b)
	if e != nil && e != io.EOF && e != io.ErrUnexpectedEOF {
		return nil, messageBlobRef{}, 0, false, e
	}
	if n == 0 && off < saved.Size {
		return nil, messageBlobRef{}, 0, false, io.ErrNoProgress
	}
	now := time.Now()
	if e = os.Chtimes(filepath.Join(s.root, "objects", saved.Blob), now, now); e != nil {
		return nil, messageBlobRef{}, 0, false, e
	}
	_ = os.Chtimes(filepath.Join(s.root, "refs", refFile(saved)), now, now)
	s.mu.Lock()
	if o, ok = s.objects[saved.Blob]; ok && o.Size == saved.Size {
		o.LastAccess = now.UnixNano()
		s.objects[saved.Blob] = o
	}
	s.mu.Unlock()
	return b[:n], saved, off + int64(n), off+int64(n) >= saved.Size, nil
}

func (s *MessageBlobStore) evictRefsLocked() error {
	type item struct {
		key, path string
		size      int64
		access    time.Time
	}
	items := make([]item, 0, len(s.refs))
	var total int64
	for key, r := range s.refs {
		path := filepath.Join(s.root, "refs", refFile(r))
		st, err := os.Stat(path)
		if err != nil {
			if os.IsNotExist(err) {
				delete(s.refs, key)
				continue
			}
			return err
		}
		x := item{key: key, path: path, size: st.Size(), access: st.ModTime()}
		items = append(items, x)
		total += st.Size()
	}
	if s.maxRefs <= 0 {
		s.maxRefs = defaultBlobMaxRefs
	}
	if s.maxRefBytes <= 0 {
		s.maxRefBytes = defaultBlobMaxRefBytes
	}
	sort.Slice(items, func(i, j int) bool {
		if !items[i].access.Equal(items[j].access) {
			return items[i].access.Before(items[j].access)
		}
		return items[i].key < items[j].key
	})
	for len(items) > s.maxRefs || total > s.maxRefBytes {
		x := items[0]
		items = items[1:]
		if err := os.Remove(x.path); err != nil && !os.IsNotExist(err) {
			return err
		}
		delete(s.refs, x.key)
		total -= x.size
	}
	return nil
}

// PurgeSessionRefs removes every ref slot that targets the given session and
// any objects that become unreferenced after the ref set shrinks. The session
// match is on the ref tuple key, so cross-session sharing of a blob (identical
// hash, same object file) is preserved: an object is only removed when no
// remaining ref points at it. Ref files are deleted from disk before the
// in-memory map is updated; errors that surface here are returned as a single
// joined error so callers can log without aborting the surrounding deletion.
func (s *MessageBlobStore) PurgeSessionRefs(project, sessionID string) error {
	if s == nil || sessionID == "" {
		return nil
	}
	s.mu.Lock()
	type deletedRef struct {
		key    string
		blobID string
	}
	var deleted []deletedRef
	for key, r := range s.refs {
		if project != "" && r.Project != project {
			continue
		}
		if r.Session != sessionID {
			continue
		}
		path := filepath.Join(s.root, "refs", refFile(r))
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			s.mu.Unlock()
			return err
		}
		deleted = append(deleted, deletedRef{key: key, blobID: r.Blob})
		delete(s.refs, key)
	}
	remaining := make(map[string]int, len(s.refs))
	for _, r := range s.refs {
		remaining[r.Blob]++
	}
	var removeObjects []string
	for _, d := range deleted {
		if remaining[d.blobID] == 0 {
			if _, ok := s.objects[d.blobID]; ok {
				removeObjects = append(removeObjects, d.blobID)
			}
		}
	}
	for _, id := range removeObjects {
		if err := os.Remove(filepath.Join(s.root, "objects", id)); err != nil && !os.IsNotExist(err) {
			s.mu.Unlock()
			return err
		}
		delete(s.objects, id)
	}
	s.mu.Unlock()
	return nil
}
func (s *MessageBlobStore) evictLocked() error {
	var a []blobObject
	var total int64
	for _, o := range s.objects {
		total += o.Size
		a = append(a, o)
	}
	sort.Slice(a, func(i, j int) bool {
		if a[i].LastAccess != a[j].LastAccess {
			return a[i].LastAccess < a[j].LastAccess
		}
		return a[i].ID < a[j].ID
	})
	for total > s.quota && len(a) > 0 {
		o := a[0]
		a = a[1:]
		if e := os.Remove(filepath.Join(s.root, "objects", o.ID)); e != nil && !os.IsNotExist(e) {
			return e
		}
		total -= o.Size
		delete(s.objects, o.ID)
	}
	if total > s.quota {
		return fmt.Errorf("blob quota exceeded")
	}
	return nil
}

type blobDescriptor struct {
	Type    string `json:"type"`
	BlobID  string `json:"blobID"`
	Size    int64  `json:"size"`
	Field   string `json:"field"`
	Preview string `json:"preview,omitempty"`
	Token   string `json:"_cmToken,omitempty"`
}
