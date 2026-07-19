package agent

import (
	"encoding/json"
	"strings"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// minAttachmentTokenHexLen is the shortest acceptable hex token for an
// attachment. Tokens produced by attachmentToken() are always 32 hex chars;
// we require at least that length so that an 8-char prefix slice never goes
// out of bounds, and to discard malformed/short inputs.
const minAttachmentTokenHexLen = 32

// localFileUploadToolNames are the exact tool part names that, when completed,
// carry a LocalFileUploadEnvelope in their output. `upload_local_file` is the
// legacy unqualified name; `code-mirror_upload_local_file` is the qualified
// name emitted by OpenCode when the MCP server is registered under the
// `code-mirror` namespace. Matching is strict/exact — no suffix or prefix
// matching.
var localFileUploadToolNames = map[string]bool{
	"upload_local_file":              true,
	"code-mirror_upload_local_file":  true,
}

func isLocalFileUploadTool(name string) bool {
	return localFileUploadToolNames[name]
}

// validAttachmentToken reports whether token looks like the kind of hex token
// we generate (non-empty, lowercase hex, length >= minAttachmentTokenHexLen).
func validAttachmentToken(token string) bool {
	if len(token) < minAttachmentTokenHexLen {
		return false
	}
	for _, r := range token {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return false
		}
	}
	return true
}

func tokenPrefixForLog(token string) string {
	if len(token) >= 8 {
		return token[:8]
	}
	return token
}

// bindAttachmentTokensFromEvent is invoked only for message.part.updated
// events. It strictly validates that the payload identifies a completed
// `upload_local_file` tool part and extracts attachment envelopes solely from
// that tool part's output. It does not recurse into arbitrary event JSON,
// user messages, tool input, or unrelated tool outputs.
func (p *OpencodeProxy) bindAttachmentTokensFromEvent(body json.RawMessage, sessionID string) {
	if sessionID == "" || len(body) == 0 {
		return
	}
	envelopes := extractCompletedUploadEnvelopes(body)
	for _, env := range envelopes {
		token := strings.TrimSpace(env.Token)
		if !validAttachmentToken(token) {
			zap.L().Debug("attachment token rejected due to shape",
				zap.String("tokenPrefix", tokenPrefixForLog(token)),
				zap.String("sessionID", sessionID),
				zap.Int("tokenLen", len(token)),
			)
			continue
		}
		if existingSession, ok := p.sessionForToken(token); ok && existingSession == sessionID {
			continue
		}
		if err := p.bindTokenToSession(token, sessionID); err != nil {
			zap.L().Debug("attachment token bind failed",
				zap.String("tokenPrefix", tokenPrefixForLog(token)),
				zap.String("sessionID", sessionID),
				zap.Error(err),
			)
		} else {
			zap.L().Info("attachment token bound to session",
				zap.String("tokenPrefix", tokenPrefixForLog(token)),
				zap.String("sessionID", sessionID),
			)
		}
	}
	p.attachmentStore().pruneExpiredPending()
}

// extractCompletedUploadEnvelopes parses a normalized message.part.updated
// event body and returns the attachment envelopes found in the completed
// upload_local_file tool part's output. Returns nil for any other event
// shape.
func extractCompletedUploadEnvelopes(body json.RawMessage) []protocol.LocalFileUploadEnvelope {
	var event struct {
		Type       string          `json:"type"`
		Properties json.RawMessage `json:"properties"`
		// Some deliveries wrap the part at the top level too.
		Part json.RawMessage `json:"part"`
	}
	if err := json.Unmarshal(body, &event); err != nil {
		return nil
	}
	if event.Type != "message.part.updated" {
		return nil
	}
	partRaw := event.Part
	if len(partRaw) == 0 {
		var wrapped struct {
			Part json.RawMessage `json:"part"`
		}
		if len(event.Properties) > 0 {
			if err := json.Unmarshal(event.Properties, &wrapped); err == nil {
				partRaw = wrapped.Part
			}
		}
	}
	if len(partRaw) == 0 {
		return nil
	}
	var part struct {
		Type  string          `json:"type"`
		Tool  string          `json:"tool"`
		State json.RawMessage `json:"state"`
	}
	if err := json.Unmarshal(partRaw, &part); err != nil {
		return nil
	}
	if part.Type != "tool" || !isLocalFileUploadTool(part.Tool) {
		return nil
	}
	if len(part.State) == 0 {
		return nil
	}
	var state struct {
		Status string          `json:"status"`
		Output json.RawMessage `json:"output"`
	}
	if err := json.Unmarshal(part.State, &state); err != nil {
		return nil
	}
	if state.Status != "completed" {
		return nil
	}
	return extractEnvelopesFromMCPOutput(state.Output)
}

// extractEnvelopesFromMCPOutput parses the output field of a completed
// tools/call response. OpenCode stores it as either the raw result object or
// a JSON string; the MCP server wraps the payload in
// `{"content":[{"type":"text","text":"<json>"}]}`.
func extractEnvelopesFromMCPOutput(output json.RawMessage) []protocol.LocalFileUploadEnvelope {
	if len(output) == 0 {
		return nil
	}
	var out []protocol.LocalFileUploadEnvelope

	// output may be a JSON string; decode it first.
	var text string
	if err := json.Unmarshal(output, &text); err == nil {
		return extractEnvelopesFromMCPOutput([]byte(text))
	}

	// Shape A: { "content": [ { "type": "text", "text": "<json>" }, ... ] }
	var mcpResult struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(output, &mcpResult); err == nil && len(mcpResult.Content) > 0 {
		for _, c := range mcpResult.Content {
			if c.Type != "text" || strings.TrimSpace(c.Text) == "" {
				continue
			}
			out = append(out, extractEnvelopesFromMCPOutput([]byte(c.Text))...)
		}
		return out
	}

	// Shape B: direct envelope object or array of envelopes.
	var single protocol.LocalFileUploadEnvelope
	if err := json.Unmarshal(output, &single); err == nil && isLocalFileEnvelopeStruct(single) {
		return []protocol.LocalFileUploadEnvelope{single}
	}
	var multi []protocol.LocalFileUploadEnvelope
	if err := json.Unmarshal(output, &multi); err == nil {
		for _, env := range multi {
			if isLocalFileEnvelopeStruct(env) {
				out = append(out, env)
			}
		}
		return out
	}
	return nil
}

func isLocalFileEnvelopeStruct(env protocol.LocalFileUploadEnvelope) bool {
	return env.Type == protocol.LocalFileAttachmentEnvelopeType &&
		strings.TrimSpace(env.Token) != "" &&
		strings.TrimSpace(env.Filename) != "" &&
		strings.TrimSpace(env.MIME) != ""
}
