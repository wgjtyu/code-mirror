package protocol

// IsAllowedDirectRequest is the browser-direct surface of the relay allowlist.
// The direct channel reaches the Agent without a Cloud hop, so a direct
// request may never carry identity, project, or session claims. Callers must
// keep the envelope bare and let the Agent derive scope from its own
// configuration.
func IsAllowedDirectRequest(target RouteTarget, method string, path string, readOnly bool) bool {
	if target != RouteTargetPi {
		return false
	}
	if method != "POST" || path != PiCodingAgentPath {
		return false
	}
	// The Pi runtime validates the operation union. The level check needs the
	// decoded operation, so callers use IsPiReadOperation for a read-only
	// lease.
	return true
}

// PiReadOperations is the subset of the Pi coding-agent operation union that
// only reads. A read-only direct lease admits exactly these operations.
var PiReadOperations = map[string]struct{}{
	PiOpProjectList:     {},
	PiOpSessionList:     {},
	PiOpSessionGet:      {},
	PiOpChatHistory:     {},
	PiOpModelList:       {},
	PiOpApprovalList:    {},
	PiOpApprovalHistory: {},
}

// IsPiReadOperation reports whether a Pi coding-agent operation only reads.
func IsPiReadOperation(operation string) bool {
	_, ok := PiReadOperations[operation]
	return ok
}

// PiDirectReadOperations is the subset of the Pi read operations that a direct
// request may carry. Catalog operations stay on the relay because Cloud
// persists or reconciles its session and project rows from their responses
// (ADR-0028, ADR-0097).
var PiDirectReadOperations = map[string]struct{}{
	PiOpChatHistory:     {},
	PiOpModelList:       {},
	PiOpApprovalList:    {},
	PiOpApprovalHistory: {},
}

// PiDirectWriteOperations is the subset of the Pi write operations that a
// writable direct lease may carry. Everything Cloud must observe or persist
// (session lifecycle) stays on the relay (ADR-0097). Prompt start and cancel
// joined the direct set when completion notifications moved from Cloud prompt
// watches to agent-driven events (ADR-0099).
var PiDirectWriteOperations = map[string]struct{}{
	PiOpChatPrompt:      {},
	PiOpChatCancel:      {},
	PiOpModelSet:        {},
	PiOpApprovalRespond: {},
	PiOpApprovalClear:   {},
}

// IsAllowedDirectPiOperation reports whether a Pi operation may cross the
// direct data plane at the given lease level.
func IsAllowedDirectPiOperation(operation string, readOnly bool) bool {
	if _, ok := PiDirectReadOperations[operation]; ok {
		return true
	}
	if readOnly {
		return false
	}
	_, ok := PiDirectWriteOperations[operation]
	return ok
}
