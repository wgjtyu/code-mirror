package agent

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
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
func (b *limitedBuffer) WriteByte(v byte) error {
	if int64(b.Len())+1 > b.limit {
		return errCompactMessageLimit
	}
	return b.Buffer.WriteByte(v)
}

type messageJSONParser struct {
	r                         io.Reader
	buf                       []byte
	pos, end                  int
	ctx                       context.Context
	store                     *MessageBlobStore
	project                   string
	read, limit, compactLimit int64
	generated                 map[string]generatedBlob
}

func newMessageJSONParser(r io.Reader, s *MessageBlobStore, project string) *messageJSONParser {
	return newMessageJSONParserContext(context.Background(), r, s, project)
}
func newMessageJSONParserContext(ctx context.Context, r io.Reader, s *MessageBlobStore, project string) *messageJSONParser {
	if ctx == nil {
		ctx = context.Background()
	}
	return &messageJSONParser{r: r, buf: make([]byte, 256<<10), ctx: ctx, store: s, project: project, limit: defaultBlobSourceLimit, compactLimit: 8 << 20, generated: map[string]generatedBlob{}}
}
func (p *messageJSONParser) refill() error {
	if err := p.ctx.Err(); err != nil {
		return err
	}
	if p.read >= p.limit {
		var probe [1]byte
		n, err := p.r.Read(probe[:])
		if n > 0 {
			return fmt.Errorf("message source exceeds limit")
		}
		if err == nil {
			return io.EOF
		}
		return err
	}
	max := int64(len(p.buf))
	if left := p.limit - p.read; left < max {
		max = left
	}
	n, err := p.r.Read(p.buf[:max])
	p.pos, p.end = 0, n
	if n > 0 {
		return nil
	}
	return err
}
func (p *messageJSONParser) get() (byte, error) {
	if p.pos == p.end {
		if err := p.refill(); err != nil {
			return 0, err
		}
	}
	b := p.buf[p.pos]
	p.pos++
	p.read++
	return b, nil
}
func (p *messageJSONParser) peek() (byte, error) {
	if p.pos == p.end {
		if err := p.refill(); err != nil {
			return 0, err
		}
	}
	return p.buf[p.pos], nil
}

// asciiSpan consumes ordinary JSON string bytes without per-byte calls.
// The caller handles the byte at the stopping position.
func (p *messageJSONParser) asciiSpan() ([]byte, error) {
	if p.pos == p.end {
		if err := p.refill(); err != nil {
			return nil, err
		}
	}
	start := p.pos
	for p.pos < p.end {
		b := p.buf[p.pos]
		if b < 0x20 || b == '"' || b == '\\' || b >= 0x80 {
			break
		}
		p.pos++
	}
	p.read += int64(p.pos - start)
	return p.buf[start:p.pos], nil
}
func spaceByte(b byte) bool { return b == ' ' || b == '\n' || b == '\r' || b == '\t' }
func (p *messageJSONParser) space() error {
	for {
		if p.pos == p.end {
			if err := p.refill(); err != nil {
				return err
			}
		}
		start := p.pos
		for p.pos < p.end && spaceByte(p.buf[p.pos]) {
			p.pos++
		}
		p.read += int64(p.pos - start)
		if p.pos < p.end {
			return nil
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
		kw := bufio.NewWriterSize(&k, 8<<10)
		if e := p.decode(kw); e != nil {
			if errors.Is(e, errCompactMessageLimit) {
				return errObjectKeyLimit
			}
			return e
		}
		if e := kw.Flush(); e != nil {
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
func (p *messageJSONParser) decode(dst *bufio.Writer) error {
	b, e := p.get()
	if e != nil || b != '"' {
		return fmt.Errorf("string")
	}
	var pendingHigh rune
	for {
		if b, err := p.peek(); err == nil && b >= 0x20 && b != '"' && b != '\\' && b < 0x80 {
			span, err := p.asciiSpan()
			if err != nil {
				return err
			}
			if len(span) != 0 {
				if _, err := dst.Write(span); err != nil {
					return err
				}
				continue
			}
		}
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
				if err := dst.WriteByte(q); err != nil {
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
			n, ok := hex4(q)
			if !ok {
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
			if _, err := dst.WriteRune(r); err != nil {
				return err
			}
			continue
		}
		if b >= 0x80 {
			if pendingHigh != 0 {
				return fmt.Errorf("surrogate")
			}
			var raw [4]byte
			raw[0] = b
			nraw := 1
			for !utf8.Valid(raw[:nraw]) {
				x, e := p.get()
				if e != nil {
					return e
				}
				raw[nraw] = x
				nraw++
				if nraw >= 4 && !utf8.Valid(raw[:nraw]) {
					return fmt.Errorf("invalid UTF-8")
				}
			}
			for i := 0; i < nraw; i++ {
				if err := dst.WriteByte(raw[i]); err != nil {
					return err
				}
			}
		} else if pendingHigh != 0 {
			return fmt.Errorf("surrogate")
		} else if err := dst.WriteByte(b); err != nil {
			return err
		}
	}
}
func hex4(q [4]byte) (uint16, bool) {
	var n uint16
	for _, b := range q {
		var v byte
		switch {
		case b >= '0' && b <= '9':
			v = b - '0'
		case b >= 'a' && b <= 'f':
			v = b - 'a' + 10
		case b >= 'A' && b <= 'F':
			v = b - 'A' + 10
		default:
			return 0, false
		}
		n = n<<4 | uint16(v)
	}
	return n, true
}
func (p *messageJSONParser) string(w *limitedBuffer, key string) error {
	if key != "diff" && key != "patch" && key != "patchText" {
		return p.copyRawString(w)
	}
	h := sha256.New()
	var e error
	spool := &candidateSpool{store: p.store, hash: h}
	defer spool.cleanup()
	limited := &candidateWriter{w: spool, limit: p.store.maxSize}
	preview := &utf8Preview{n: 512}
	pw := bufio.NewWriterSize(io.MultiWriter(limited, preview), 256<<10)
	if e = p.decode(pw); e != nil {
		return e
	}
	if e = pw.Flush(); e != nil {
		return e
	}
	if spool.file == nil {
		b := spool.mem.Bytes()
		q, e := json.Marshal(string(b))
		if e != nil {
			return e
		}
		return p.put(w, q...)
	}
	name := spool.file.Name()
	if e = spool.file.Sync(); e != nil {
		return e
	}
	st, e := spool.file.Stat()
	if e != nil {
		return e
	}
	id, n, e := p.store.commitCandidate(name, hex.EncodeToString(h.Sum(nil)), st.Size())
	if e != nil {
		return e
	}
	spool.committed = true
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

type candidateSpool struct {
	store     *MessageBlobStore
	mem       bytes.Buffer
	file      *os.File
	hash      io.Writer
	committed bool
}

func (s *candidateSpool) cleanup() {
	if s.file != nil {
		_ = s.file.Close()
	}
	if !s.committed && s.file != nil {
		_ = os.Remove(s.file.Name())
	}
}

func (s *candidateSpool) Write(p []byte) (int, error) {
	if s.file == nil && int64(s.mem.Len()+len(p)) < s.store.threshold {
		return s.mem.Write(p)
	}
	if s.file == nil {
		f, err := os.CreateTemp(s.store.root, "candidate-")
		if err != nil {
			return 0, err
		}
		s.file = f
		if _, err = s.file.Write(s.mem.Bytes()); err != nil {
			return 0, err
		}
		_, _ = s.hash.Write(s.mem.Bytes())
		s.mem.Reset()
	}
	n, err := s.file.Write(p)
	if n > 0 {
		_, _ = s.hash.Write(p[:n])
	}
	return n, err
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
	if e := w.WriteByte(b); e != nil {
		return e
	}
	var high rune
	for {
		if high == 0 {
			b, err := p.peek()
			if err == nil && b >= 0x20 && b != '"' && b != '\\' && b < 0x80 {
				span, err := p.asciiSpan()
				if err != nil {
					return err
				}
				if len(span) != 0 {
					if err := p.put(w, span...); err != nil {
						return err
					}
					continue
				}
			}
		}
		b, e = p.get()
		if e != nil {
			return e
		}
		if e := w.WriteByte(b); e != nil {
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
				if e := w.WriteByte(b); e != nil {
					return e
				}
			} else {
				if e := w.WriteByte(b); e != nil {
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
				n, _ := hex4(q)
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
	if w.b.Len() >= w.n {
		return len(p), nil
	}
	for _, r := range string(p) {
		x := []byte(string(r))
		if w.b.Len()+len(x) > w.n {
			break
		}
		w.b.Write(x)
		if w.b.Len() >= w.n {
			break
		}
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
func bindAndCleanMessageBlobs(compact []byte, generated map[string]generatedBlob, store *MessageBlobStore, project, session, expectedMessageID string, skipBind bool) ([]byte, error) {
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
	if !skipBind {
		if err := store.BindBatch(refs); err != nil {
			return nil, err
		}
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
	return newMessageArrayReaderContext(context.Background(), r, s, project)
}
func newMessageArrayReaderContext(ctx context.Context, r io.Reader, s *MessageBlobStore, project string) *messageArrayReader {
	return &messageArrayReader{p: newMessageJSONParserContext(ctx, r, s, project)}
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
