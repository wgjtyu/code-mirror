package agent

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"unicode/utf8"
)

var errCompactMessageLimit = errors.New("compact message exceeds limit")
var errBlobCandidateLimit = errors.New("message blob candidate exceeds maximum size")
var errObjectKeyLimit = errors.New("object key exceeds maximum size")

const maxJSONNestingDepth = 256

type generatedBlob struct{ Ref messageBlobRef }
type limitedBuffer struct {
	bytes.Buffer
	limit int64
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if int64(b.Len())+int64(len(p)) > b.limit {
		return 0, errCompactMessageLimit
	}
	return b.Buffer.Write(p)
}

type messageJSONParser struct {
	r                         *bufio.Reader
	store                     *MessageBlobStore
	project                   string
	read, limit, compactLimit int64
	generated                 map[string]generatedBlob
	temp                      []string
}

func newMessageJSONParser(r io.Reader, s *MessageBlobStore, project string) *messageJSONParser {
	return &messageJSONParser{r: bufio.NewReaderSize(r, 32<<10), store: s, project: project, limit: defaultBlobSourceLimit, compactLimit: 8 << 20, generated: map[string]generatedBlob{}}
}
func (p *messageJSONParser) get() (byte, error) {
	if p.read >= p.limit {
		return 0, fmt.Errorf("message source exceeds limit")
	}
	b, e := p.r.ReadByte()
	if e == nil {
		p.read++
	}
	return b, e
}
func (p *messageJSONParser) peek() (byte, error) {
	b, e := p.r.Peek(1)
	if e != nil {
		return 0, e
	}
	return b[0], nil
}
func spaceByte(b byte) bool { return b == ' ' || b == '\n' || b == '\r' || b == '\t' }
func (p *messageJSONParser) space() error {
	for {
		b, e := p.peek()
		if e != nil {
			return e
		}
		if !spaceByte(b) {
			return nil
		}
		_, e = p.get()
		if e != nil {
			return e
		}
	}
}
func (p *messageJSONParser) put(w *limitedBuffer, b ...byte) error { _, e := w.Write(b); return e }
func (p *messageJSONParser) value(w *limitedBuffer, key string, depth int) error {
	if e := p.space(); e != nil {
		return e
	}
	b, e := p.peek()
	if e != nil {
		return e
	}
	switch b {
	case '{':
		return p.object(w, depth)
	case '[':
		return p.array(w, depth)
	case '"':
		return p.string(w, key)
	default:
		return p.literal(w)
	}
}
func (p *messageJSONParser) literal(w *limitedBuffer) error {
	var x []byte
	for {
		b, e := p.peek()
		if e == io.EOF {
			break
		}
		if e != nil {
			return e
		}
		if spaceByte(b) || b == ',' || b == ']' || b == '}' {
			break
		}
		if len(x) >= 256 {
			return fmt.Errorf("literal too long")
		}
		p.get()
		x = append(x, b)
	}
	if len(x) == 0 {
		return fmt.Errorf("empty value")
	}
	if !validLiteral(x) {
		return fmt.Errorf("invalid literal")
	}
	return p.put(w, x...)
}
func validLiteral(x []byte) bool {
	return string(x) == "true" || string(x) == "false" || string(x) == "null" || jsonNumber(x)
}
func jsonNumber(x []byte) bool {
	if len(x) == 0 || len(x) > 256 {
		return false
	}
	i := 0
	if x[i] == '-' {
		i++
		if i == len(x) {
			return false
		}
	}
	if x[i] == '0' {
		i++
		if i < len(x) && x[i] >= '0' && x[i] <= '9' {
			return false
		}
	} else {
		if x[i] < '1' || x[i] > '9' {
			return false
		}
		for i < len(x) && x[i] >= '0' && x[i] <= '9' {
			i++
		}
	}
	if i < len(x) && x[i] == '.' {
		i++
		start := i
		for i < len(x) && x[i] >= '0' && x[i] <= '9' {
			i++
		}
		if i == start {
			return false
		}
	}
	if i < len(x) && (x[i] == 'e' || x[i] == 'E') {
		i++
		if i < len(x) && (x[i] == '+' || x[i] == '-') {
			i++
		}
		start := i
		for i < len(x) && x[i] >= '0' && x[i] <= '9' {
			i++
		}
		if i == start {
			return false
		}
	}
	return i == len(x)
}
func (p *messageJSONParser) object(w *limitedBuffer, depth int) error {
	if depth >= maxJSONNestingDepth {
		return fmt.Errorf("JSON nesting exceeds %d", maxJSONNestingDepth)
	}
	if _, e := p.get(); e != nil {
		return e
	}
	if e := p.put(w, '{'); e != nil {
		return e
	}
	first := true
	for {
		if e := p.space(); e != nil && e != io.EOF {
			return e
		}
		b, e := p.peek()
		if e != nil {
			return e
		}
		if b == '}' {
			p.get()
			return p.put(w, '}')
		}
		if b != '"' {
			return fmt.Errorf("object key")
		}
		var k limitedBuffer
		k.limit = 4096
		if e := p.decode(&k); e != nil {
			if errors.Is(e, errCompactMessageLimit) {
				return errObjectKeyLimit
			}
			return e
		}
		if e := p.space(); e != nil {
			return e
		}
		b, e = p.get()
		if e != nil || b != ':' {
			return fmt.Errorf("object colon")
		}
		if !first {
			if e := p.put(w, ','); e != nil {
				return e
			}
		}
		first = false
		raw, e := json.Marshal(k.String())
		if e != nil {
			return e
		}
		if e := p.put(w, raw...); e != nil {
			return e
		}
		if e := p.put(w, ':'); e != nil {
			return e
		}
		if e := p.value(w, string(k.Bytes()), depth+1); e != nil {
			return e
		}
		p.space()
		b, e = p.get()
		if e != nil {
			return e
		}
		if b == '}' {
			return p.put(w, '}')
		}
		if b != ',' {
			return fmt.Errorf("object separator")
		}
		p.space()
		if b, _ = p.peek(); b == '}' {
			return fmt.Errorf("trailing comma")
		}
	}
}
func (p *messageJSONParser) array(w *limitedBuffer, depth int) error {
	if depth >= maxJSONNestingDepth {
		return fmt.Errorf("JSON nesting exceeds %d", maxJSONNestingDepth)
	}
	if _, e := p.get(); e != nil {
		return e
	}
	if e := p.put(w, '['); e != nil {
		return e
	}
	first := true
	for {
		if e := p.space(); e != nil && e != io.EOF {
			return e
		}
		b, e := p.peek()
		if e != nil {
			return e
		}
		if b == ']' {
			p.get()
			return p.put(w, ']')
		}
		if !first {
			if e := p.put(w, ','); e != nil {
				return e
			}
		}
		first = false
		if e := p.value(w, "", depth+1); e != nil {
			return e
		}
		p.space()
		b, e = p.get()
		if e != nil {
			return e
		}
		if b == ']' {
			return p.put(w, ']')
		}
		if b != ',' {
			return fmt.Errorf("array separator")
		}
		p.space()
		if b, _ = p.peek(); b == ']' {
			return fmt.Errorf("trailing comma")
		}
	}
}
func (p *messageJSONParser) decode(dst io.Writer) error {
	b, e := p.get()
	if e != nil || b != '"' {
		return fmt.Errorf("string")
	}
	var pendingHigh rune
	for {
		b, e = p.get()
		if e != nil {
			return e
		}
		if b == '"' {
			if pendingHigh != 0 {
				return fmt.Errorf("surrogate")
			}
			return nil
		}
		if b < 0x20 {
			return fmt.Errorf("control")
		}
		if b == '\\' {
			x, e := p.get()
			if e != nil {
				return e
			}
			if x != 'u' {
				if pendingHigh != 0 {
					return fmt.Errorf("surrogate")
				}
				var q byte
				switch x {
				case '"', '\\', '/':
					q = x
				case 'b':
					q = '\b'
				case 'f':
					q = '\f'
				case 'n':
					q = '\n'
				case 'r':
					q = '\r'
				case 't':
					q = '\t'
				default:
					return fmt.Errorf("escape")
				}
				if _, err := dst.Write([]byte{q}); err != nil {
					return err
				}
				continue
			}
			var q [4]byte
			for i := range q {
				q[i], e = p.get()
				if e != nil {
					return e
				}
			}
			n, e := strconv.ParseUint(string(q[:]), 16, 16)
			if e != nil {
				return fmt.Errorf("escape")
			}
			r := rune(n)
			if r >= 0xd800 && r <= 0xdbff {
				if pendingHigh != 0 {
					return fmt.Errorf("surrogate")
				}
				pendingHigh = r
				continue
			}
			if r >= 0xdc00 && r <= 0xdfff {
				if pendingHigh == 0 {
					return fmt.Errorf("surrogate")
				}
				r = 0x10000 + (pendingHigh-0xd800)<<10 + (r - 0xdc00)
				pendingHigh = 0
			} else if pendingHigh != 0 {
				return fmt.Errorf("surrogate")
			}
			var z [4]byte
			n2 := utf8.EncodeRune(z[:], r)
			if _, err := dst.Write(z[:n2]); err != nil {
				return err
			}
			continue
		}
		if b >= 0x80 {
			if pendingHigh != 0 {
				return fmt.Errorf("surrogate")
			}
			buf := []byte{b}
			for !utf8.Valid(buf) {
				x, e := p.get()
				if e != nil {
					return e
				}
				buf = append(buf, x)
				if len(buf) >= 4 && !utf8.Valid(buf) {
					return fmt.Errorf("invalid UTF-8")
				}
			}
			if _, err := dst.Write(buf); err != nil {
				return err
			}
		} else if pendingHigh != 0 {
			return fmt.Errorf("surrogate")
		} else if _, err := dst.Write([]byte{b}); err != nil {
			return err
		}
	}
}
func (p *messageJSONParser) string(w *limitedBuffer, key string) error {
	if key != "diff" && key != "patch" && key != "patchText" {
		return p.copyRawString(w)
	}
	tmp, e := os.CreateTemp(p.store.root, "candidate-")
	if e != nil {
		return e
	}
	name := tmp.Name()
	p.temp = append(p.temp, name)
	defer tmp.Close()
	defer os.Remove(name)
	h := sha256.New()
	limited := &candidateWriter{w: io.MultiWriter(tmp, h), limit: p.store.maxSize}
	pw := bufio.NewWriterSize(limited, 32<<10)
	preview := &utf8Preview{n: 512}
	mw := io.MultiWriter(pw, preview)
	if e = p.decode(mw); e != nil {
		tmp.Close()
		return e
	}
	if e = pw.Flush(); e != nil {
		return e
	}
	if e = tmp.Sync(); e != nil {
		_ = tmp.Close()
		return e
	}
	st, e := tmp.Stat()
	if e != nil {
		return e
	}
	if e = tmp.Close(); e != nil {
		return e
	}
	if st.Size() < p.store.threshold {
		b, e := os.ReadFile(name)
		if e != nil {
			return e
		}
		q, e := json.Marshal(string(b))
		if e != nil {
			return e
		}
		return p.put(w, q...)
	}
	id, n, e := p.store.commitCandidate(name, hex.EncodeToString(h.Sum(nil)), st.Size())
	if e != nil {
		return e
	}
	tok := make([]byte, 16)
	if _, e = rand.Read(tok); e != nil {
		return e
	}
	token := hex.EncodeToString(tok)
	p.generated[token] = generatedBlob{Ref: messageBlobRef{Project: p.project, Field: key, Blob: id, Size: n}}
	d := blobDescriptor{Type: messageBlobType, BlobID: id, Size: n, Field: key, Preview: preview.String(), Token: token}
	return p.put(w, mustJSON(d)...)
}

type candidateWriter struct {
	w        io.Writer
	n, limit int64
}

func (w *candidateWriter) Write(p []byte) (int, error) {
	if w.n+int64(len(p)) > w.limit {
		return 0, errBlobCandidateLimit
	}
	n, err := w.w.Write(p)
	w.n += int64(n)
	return n, err
}
func (p *messageJSONParser) copyRawString(w *limitedBuffer) error {
	b, e := p.get()
	if e != nil || b != '"' {
		return fmt.Errorf("string")
	}
	if e := p.put(w, b); e != nil {
		return e
	}
	var high rune
	for {
		b, e = p.get()
		if e != nil {
			return e
		}
		if e := p.put(w, b); e != nil {
			return e
		}
		if b == '\\' {
			b, e = p.get()
			if e != nil {
				return e
			}
			if b != 'u' {
				switch b {
				case '\\', '"', '/', 'b', 'f', 'n', 'r', 't':
				default:
					return fmt.Errorf("escape")
				}
				if e := p.put(w, b); e != nil {
					return e
				}
			} else {
				if e := p.put(w, b); e != nil {
					return e
				}
				var q [4]byte
				for i := range q {
					q[i], e = p.get()
					if e != nil {
						return e
					}
					if !((q[i] >= '0' && q[i] <= '9') || (q[i] >= 'a' && q[i] <= 'f') || (q[i] >= 'A' && q[i] <= 'F')) {
						return fmt.Errorf("escape")
					}
				}
				n, _ := strconv.ParseUint(string(q[:]), 16, 16)
				r := rune(n)
				if high != 0 {
					if r < 0xdc00 || r > 0xdfff {
						return fmt.Errorf("surrogate")
					}
					high = 0
				} else if r >= 0xd800 && r <= 0xdbff {
					high = r
				} else if r >= 0xdc00 && r <= 0xdfff {
					return fmt.Errorf("surrogate")
				}
				if e := p.put(w, q[:]...); e != nil {
					return e
				}
			}
			continue
		}
		if b == '"' {
			if high != 0 {
				return fmt.Errorf("surrogate")
			}
			return nil
		}
		if b < 0x20 {
			return fmt.Errorf("control")
		}
		if b >= 0x80 {
			buf := []byte{b}
			for !utf8.Valid(buf) {
				x, e := p.get()
				if e != nil {
					return e
				}
				buf = append(buf, x)
				if len(buf) >= 4 && !utf8.Valid(buf) {
					return fmt.Errorf("invalid UTF-8")
				}
			}
			if high != 0 {
				return fmt.Errorf("surrogate")
			}
			if e := p.put(w, buf[1:]...); e != nil {
				return e
			}
		} else if high != 0 {
			return fmt.Errorf("surrogate")
		}
	}
}
func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

type utf8Preview struct {
	b bytes.Buffer
	n int
}

func (w *utf8Preview) Write(p []byte) (int, error) {
	for _, r := range string(p) {
		x := []byte(string(r))
		if w.b.Len()+len(x) > w.n {
			break
		}
		w.b.Write(x)
	}
	return len(p), nil
}
func (w *utf8Preview) String() string { return w.b.String() }
func (p *messageJSONParser) message() ([]byte, map[string]generatedBlob, error) {
	p.generated = map[string]generatedBlob{}
	var w limitedBuffer
	w.limit = p.compactLimit
	if e := p.value(&w, "", 0); e != nil {
		return nil, nil, e
	}
	return w.Bytes(), p.generated, nil
}
func rewriteMessageBlobs(raw []byte, s *MessageBlobStore, project string) ([]byte, map[string]generatedBlob, error) {
	p := newMessageJSONParser(bytes.NewReader(raw), s, project)
	b, g, e := p.message()
	if e != nil {
		return nil, nil, e
	}
	if e = p.space(); e != io.EOF {
		return nil, nil, fmt.Errorf("trailing root data")
	}
	return b, g, nil
}

// bindAndCleanMessageBlobs authenticates only descriptors emitted by this parse.
func bindAndCleanMessageBlobs(compact []byte, generated map[string]generatedBlob, store *MessageBlobStore, project, session, expectedMessageID string) ([]byte, error) {
	var root map[string]any
	if err := json.Unmarshal(compact, &root); err != nil {
		return nil, err
	}
	if len(generated) == 0 && expectedMessageID == "" {
		return compact, nil
	}
	if len(generated) != 0 && store == nil {
		return nil, fmt.Errorf("message blob store unavailable")
	}
	info, ok := root["info"].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("message info missing")
	}
	mid, ok := info["id"].(string)
	if !ok || mid == "" {
		return nil, fmt.Errorf("message id missing")
	}
	if expectedMessageID != "" && mid != expectedMessageID {
		return nil, fmt.Errorf("message id mismatch")
	}
	parts, ok := root["parts"].([]any)
	if !ok {
		if len(generated) != 0 {
			return nil, fmt.Errorf("message parts missing")
		}
		return json.Marshal(root)
	}
	seen := map[string]int{}
	refs := make([]messageBlobRef, 0, len(generated))
	for _, item := range parts {
		part, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("invalid message part")
		}
		pid, ok := part["id"].(string)
		if !ok || pid == "" {
			if len(generated) != 0 {
				return nil, fmt.Errorf("message part id missing")
			}
			continue
		}
		var walk func(any) error
		walk = func(v any) error {
			switch x := v.(type) {
			case map[string]any:
				if token, ok := x["_cmToken"].(string); ok {
					if g, exists := generated[token]; exists {
						seen[token]++
						d := blobDescriptor{Type: stringValue(x["type"]), BlobID: stringValue(x["blobID"]), Size: int64Value(x["size"]), Field: stringValue(x["field"])}
						if d.Type != messageBlobType || d.BlobID != g.Ref.Blob || d.Size != g.Ref.Size || d.Field != g.Ref.Field {
							return fmt.Errorf("message blob descriptor mismatch")
						}
						refs = append(refs, messageBlobRef{Project: project, Session: session, Message: mid, Part: pid, Field: d.Field, Blob: d.BlobID, Size: d.Size})
					}
					delete(x, "_cmToken")
				}
				for _, child := range x {
					if err := walk(child); err != nil {
						return err
					}
				}
			case []any:
				for _, child := range x {
					if err := walk(child); err != nil {
						return err
					}
				}
			}
			return nil
		}
		if err := walk(part); err != nil {
			return nil, err
		}
	}
	for token := range generated {
		if seen[token] != 1 {
			return nil, fmt.Errorf("generated blob token count")
		}
	}
	if err := store.BindBatch(refs); err != nil {
		return nil, err
	}
	return json.Marshal(root)
}

func stringValue(v any) string { s, _ := v.(string); return s }
func int64Value(v any) int64   { n, _ := v.(float64); return int64(n) }

type messageArrayReader struct {
	p           *messageJSONParser
	first, done bool
}

func newMessageArrayReader(r io.Reader, s *MessageBlobStore, project string) *messageArrayReader {
	return &messageArrayReader{p: newMessageJSONParser(r, s, project)}
}
func (a *messageArrayReader) Begin() error {
	if e := a.p.space(); e != nil {
		return e
	}
	b, e := a.p.get()
	if e != nil || b != '[' {
		return fmt.Errorf("message response is not array")
	}
	a.first = true
	return nil
}
func (a *messageArrayReader) Next() ([]byte, map[string]generatedBlob, bool, error) {
	if a.done {
		return nil, nil, true, nil
	}
	if e := a.p.space(); e != nil {
		return nil, nil, false, e
	}
	b, e := a.p.peek()
	if e != nil {
		return nil, nil, false, e
	}
	if b == ']' {
		if _, e = a.p.get(); e != nil {
			return nil, nil, false, e
		}
		if e = a.p.space(); e != io.EOF {
			return nil, nil, false, fmt.Errorf("trailing root data")
		}
		a.done = true
		return nil, nil, true, nil
	}
	if !a.first {
		if b, e = a.p.get(); e != nil || b != ',' {
			return nil, nil, false, fmt.Errorf("array separator")
		}
		a.p.space()
		if b, _ = a.p.peek(); b == ']' {
			return nil, nil, false, fmt.Errorf("trailing comma")
		}
	}
	a.first = false
	v, g, e := a.p.message()
	if e != nil {
		return nil, nil, false, e
	}
	return v, g, false, nil
}
