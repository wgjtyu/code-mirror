package agent

import (
	"encoding/json"
	"math"
	"net/url"
	"sync"
	"time"

	"code-mirror/packages/protocol"
)

const (
	messagePageCacheSchema       = "message-page-v1"
	messagePageCacheBytes  int64 = 256 << 20
	messagePageCacheItems        = 512
	messagePageCacheTTL          = 60 * time.Second
)

type messagePageCacheEntry struct {
	key      string
	project  string
	session  string
	envelope protocol.Envelope
	refs     []messageBlobRef
	size     int64
	created  time.Time
	used     time.Time
}
type messagePageCache struct {
	mu         sync.Mutex
	entries    map[string]*messagePageCacheEntry
	bytes      int64
	now        func() time.Time
	maxBytes   int64
	maxItems   int
	ttl        time.Duration
	generation uint64
	mutations  int
}

type messagePageCacheMutation struct {
	project string
	session string
}

func newMessagePageCache() *messagePageCache {
	return &messagePageCache{entries: map[string]*messagePageCacheEntry{}, now: time.Now, maxBytes: messagePageCacheBytes, maxItems: messagePageCacheItems, ttl: messagePageCacheTTL}
}

func cloneEnvelope(e protocol.Envelope) protocol.Envelope {
	e.Body = append([]byte(nil), e.Body...)
	if e.Headers != nil {
		headers := e.Headers
		e.Headers = map[string]string{}
		for k, v := range headers {
			e.Headers[k] = v
		}
	}
	return e
}

func (c *messagePageCache) get(key string, blobs *MessageBlobStore) (protocol.Envelope, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.mutations > 0 {
		return protocol.Envelope{}, false
	}
	e, ok := c.entries[key]
	if !ok {
		return protocol.Envelope{}, false
	}
	now := c.now()
	if now.Sub(e.created) >= c.ttl || (len(e.refs) > 0 && (blobs == nil || !blobs.HasRefs(e.refs))) {
		c.removeLocked(key)
		return protocol.Envelope{}, false
	}
	e.used = now
	return cloneEnvelope(e.envelope), true
}

func (c *messagePageCache) generationSnapshot() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.generation
}

func (c *messagePageCache) put(key, project, session string, envelope protocol.Envelope, refs []messageBlobRef) {
	c.putAtGeneration(c.generationSnapshot(), key, project, session, envelope, refs)
}

func (c *messagePageCache) putAtGeneration(generation uint64, key, project, session string, envelope protocol.Envelope, refs []messageBlobRef) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if generation != c.generation || c.mutations > 0 {
		return false
	}
	now := c.now()
	e := &messagePageCacheEntry{key: key, project: project, session: session, envelope: cloneEnvelope(envelope), refs: append([]messageBlobRef(nil), refs...), created: now, used: now}
	e.size = int64(len(e.envelope.Body))
	for k, v := range e.envelope.Headers {
		e.size += int64(len(k) + len(v))
	}
	if old := c.entries[key]; old != nil {
		c.bytes -= old.size
	}
	c.entries[key] = e
	c.bytes += e.size
	c.evictLocked()
	return true
}

func (c *messagePageCache) beginMutation(project, session string) messagePageCacheMutation {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	mutation := messagePageCacheMutation{project: project, session: session}
	if session == "" {
		c.entries = map[string]*messagePageCacheEntry{}
		c.bytes = 0
	} else {
		c.invalidateLocked(project, session)
	}
	c.mutations++
	return mutation
}

func (c *messagePageCache) endMutation(mutation messagePageCacheMutation) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	if mutation.session == "" {
		c.entries = map[string]*messagePageCacheEntry{}
		c.bytes = 0
	} else {
		c.invalidateLocked(mutation.project, mutation.session)
	}
	if c.mutations > 0 {
		c.mutations--
	}
}

func (c *messagePageCache) evictLocked() {
	for len(c.entries) > c.maxItems || c.bytes > c.maxBytes {
		var oldest *messagePageCacheEntry
		for _, e := range c.entries {
			if oldest == nil || e.used.Before(oldest.used) {
				oldest = e
			}
		}
		if oldest == nil {
			return
		}
		c.removeLocked(oldest.key)
	}
}

func (c *messagePageCache) removeLocked(key string) {
	if e := c.entries[key]; e != nil {
		c.bytes -= e.size
		delete(c.entries, key)
	}
}

func (c *messagePageCache) clear() {
	c.mu.Lock()
	c.entries = map[string]*messagePageCacheEntry{}
	c.bytes = 0
	c.generation++
	c.mu.Unlock()
}

func (c *messagePageCache) invalidate(project, session string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	c.invalidateLocked(project, session)
}

// invalidateSessionAcrossProjects drops every cached page that came from the
// given session regardless of which project path produced it. Session
// identity is the cache's scope key, so a move between projects would
// otherwise leave a stale entry that resurrects the deleted session on the
// next page render.
func (c *messagePageCache) invalidateSessionAcrossProjects(session string) {
	if c == nil || session == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for key, entry := range c.entries {
		if entry.session == session {
			c.removeLocked(key)
		}
	}
	c.generation++
}

func (c *messagePageCache) invalidateLocked(project, session string) {
	for key := range c.entries {
		e := c.entries[key]
		if e.project == project && e.session == session {
			c.removeLocked(key)
		}
	}
}

func messagePageCacheKey(base, project, path, query string, serveEpoch uint64) string {
	values, err := url.ParseQuery(query)
	if err == nil {
		query = values.Encode()
	}
	key, _ := json.Marshal([]any{messagePageCacheSchema, base, project, messageSessionID(path), path, query, serveEpoch})
	return string(key)
}

func messagePageRefs(body []byte, project, fallbackSession string) ([]messageBlobRef, bool) {
	var value any
	if json.Unmarshal(body, &value) != nil {
		return nil, false
	}
	var refs []messageBlobRef
	valid := true
	var walk func(any, string, string, string)
	walk = func(v any, session, message, part string) {
		switch x := v.(type) {
		case []any:
			for _, item := range x {
				walk(item, session, message, part)
			}
		case map[string]any:
			if typ, _ := x["type"].(string); typ == messageBlobType {
				blob, _ := x["blobID"].(string)
				field, _ := x["field"].(string)
				size, sizeOK := x["size"].(float64)
				r := messageBlobRef{Project: project, Session: session, Message: message, Part: part, Field: field, Blob: blob, Size: int64(size)}
				if !sizeOK || math.IsNaN(size) || math.IsInf(size, 0) || math.Trunc(size) != size || !validRef(r) {
					valid = false
				} else {
					refs = append(refs, r)
				}
			}
			if info, ok := x["info"].(map[string]any); ok {
				s, _ := info["sessionID"].(string)
				if s != "" {
					session = s
				}
				if s, ok := info["id"].(string); ok {
					message = s
				}
			}
			if parts, ok := x["parts"].([]any); ok {
				for _, item := range parts {
					pid := ""
					if p, ok := item.(map[string]any); ok {
						pid, _ = p["id"].(string)
					}
					walk(item, session, message, pid)
				}
			}
			for k, item := range x {
				if k != "_cmToken" && k != "parts" {
					walk(item, session, message, part)
				}
			}
		}
	}
	walk(value, fallbackSession, "", "")
	return refs, valid
}
