import type { PiApproval, PiApprovalCursor, PiApprovalList, PiApprovalEvent, PiApprovalQuestion, PiApprovalQuestionOption } from "./api";
import type { PendingPiApproval } from "./store";

const cursorKeys = new Set(["epoch", "sequence"]);
const approvalKeys = new Set(["id", "sessionId", "backend", "tool", "path", "command", "questions", "reviewerFeedback", "createdAt", "expiresAt"]);
const questionKeys = new Set(["id", "header", "question", "options", "isOther", "isSecret"]);
const questionOptionKeys = new Set(["label", "description"]);
const listKeys = new Set(["approvals", "cursor"]);
const eventKeys = new Set(["type", "sessionId", "epoch", "sequence", "approvals"]);
const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function parsePiApproval(value: unknown): PiApproval | null {
  if (!isExactRecord(value, approvalKeys)) return null;
  if (typeof value.id !== "string" || !/^pia_[A-Za-z0-9_-]+$/.test(value.id) || utf8Bytes(value.id) > 128) return null;
  if (!validSessionId(value.sessionId)) return null;
    // 后端标识遵循 ValidateBackendID；缺省和空字符串都按旧版 Pi 审批处理。
    const source: Pick<PiApproval, "backend"> = {};
    if ("backend" in value && value.backend !== "") {
        if (typeof value.backend !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value.backend)) return null;
        source.backend = value.backend;
    }
  if (value.tool !== "read" && value.tool !== "write" && value.tool !== "edit" && value.tool !== "bash" && value.tool !== "question") return null;
  if (typeof value.createdAt !== "string" || !rfc3339.test(value.createdAt)) return null;
  const createdAt = Date.parse(value.createdAt);
  if (!Number.isFinite(createdAt)) return null;
  let expiresAt: string | undefined;
  if ("expiresAt" in value) {
    if (typeof value.expiresAt !== "string" || !rfc3339.test(value.expiresAt)) return null;
    const parsedExpiresAt = Date.parse(value.expiresAt);
    if (!Number.isFinite(parsedExpiresAt) || parsedExpiresAt <= createdAt) return null;
    expiresAt = value.expiresAt;
  }
  const expiry = expiresAt === undefined ? {} : { expiresAt };
  let reviewerFeedback: string | undefined;
  if ("reviewerFeedback" in value) {
    if (typeof value.reviewerFeedback !== "string" || value.reviewerFeedback.includes("\0") || utf8Bytes(value.reviewerFeedback) > 1024) return null;
    reviewerFeedback = value.reviewerFeedback;
  }
  const feedback = reviewerFeedback === undefined ? {} : { reviewerFeedback };
  if (value.tool === "question") {
      if ("path" in value || "command" in value || !Array.isArray(value.questions)) return null;
      const questions = parseApprovalQuestions(value.questions);
      if (!questions) return null;
      return { id: value.id, sessionId: value.sessionId, ...source, tool: value.tool, questions, ...feedback, createdAt: value.createdAt, ...expiry };
  }
  if ("questions" in value) return null;
  if (value.tool === "bash") {
    if ("path" in value || typeof value.command !== "string" || !value.command || value.command.includes("\0") || utf8Bytes(value.command) > 8192) return null;
    return { id: value.id, sessionId: value.sessionId, ...source, tool: value.tool, command: value.command, ...feedback, createdAt: value.createdAt, ...expiry };
  }
  if ("command" in value || typeof value.path !== "string" || !validAbsoluteWirePath(value.path) || utf8Bytes(value.path) > 4096) return null;
    return { id: value.id, sessionId: value.sessionId, ...source, tool: value.tool, path: value.path, ...feedback, createdAt: value.createdAt, ...expiry };
}

function parseApprovalQuestions(raw: unknown[]): PiApprovalQuestion[] | null {
    if (raw.length === 0 || raw.length > 16) return null;
    const questions: PiApprovalQuestion[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!isExactRecord(item, questionKeys)) return null;
        if (typeof item.id !== "string" || !item.id || utf8Bytes(item.id) > 128 || /[\0\n\r\t]/.test(item.id) || seen.has(item.id)) return null;
        if (typeof item.question !== "string" || !item.question || utf8Bytes(item.question) > 2048 || item.question.includes("\0")) return null;
        if ("header" in item && (typeof item.header !== "string" || utf8Bytes(item.header) > 2048 || item.header.includes("\0"))) return null;
        if ("isOther" in item && typeof item.isOther !== "boolean") return null;
        if ("isSecret" in item && typeof item.isSecret !== "boolean") return null;
        const header = typeof item.header === "string" && item.header ? item.header : undefined;
        let options: PiApprovalQuestionOption[] | undefined;
        if ("options" in item && item.options !== undefined) {
            if (!Array.isArray(item.options) || item.options.length > 16) return null;
            options = [];
            for (const opt of item.options) {
                if (!isExactRecord(opt, questionOptionKeys)) return null;
                if (typeof opt.label !== "string" || !opt.label || utf8Bytes(opt.label) > 2048 || opt.label.includes("\0")) return null;
                if ("description" in opt && (typeof opt.description !== "string" || utf8Bytes(opt.description) > 2048 || opt.description.includes("\0"))) return null;
                const description = typeof opt.description === "string" && opt.description ? opt.description : undefined;
                options.push({ label: opt.label, ...(description ? { description } : {}) });
            }
        }
        seen.add(item.id);
        questions.push({
            id: item.id,
            ...(header ? { header } : {}),
            question: item.question,
            ...(options ? { options } : {}),
            ...(item.isOther ? { isOther: true } : {}),
            ...(item.isSecret ? { isSecret: true } : {}),
        });
    }
    return questions;
}

export function parsePiApprovalCursor(value: unknown): PiApprovalCursor | null {
  if (!isExactRecord(value, cursorKeys) || typeof value.epoch !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value.epoch) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0) return null;
  return { epoch: value.epoch, sequence: Number(value.sequence) };
}

export function parsePiApprovalList(value: unknown, expectedSessionId?: string): PiApprovalList | null {
  if (!isExactRecord(value, listKeys) || !Array.isArray(value.approvals) || value.approvals.length > 1000) return null;
  const cursor = parsePiApprovalCursor(value.cursor);
  if (!cursor) return null;
  const approvals = parseApprovalArray(value.approvals, expectedSessionId);
  return approvals ? { approvals, cursor } : null;
}

export function parsePiApprovalEvent(data: string): PiApprovalEvent | null {
  try {
    const outer: unknown = JSON.parse(data);
    const value = isRecord(outer) && isRecord(outer.body) ? outer.body : outer;
    if (!isExactRecord(value, eventKeys)) return null;
    if ((value.type !== "approval.replaced" && value.type !== "approval.resync") || !validSessionId(value.sessionId) || !Array.isArray(value.approvals) || value.approvals.length > 1000) return null;
    const cursor = parsePiApprovalCursor({ epoch: value.epoch, sequence: value.sequence });
    if (!cursor || cursor.sequence < 1 || (value.type === "approval.resync" && value.approvals.length !== 0)) return null;
    const approvals = parseApprovalArray(value.approvals, value.sessionId);
    if (!approvals) return null;
    return { type: value.type, sessionId: value.sessionId, ...cursor, approvals };
  } catch {
    return null;
  }
}

export function pendingPiApproval(approval: PiApproval, deviceId: string, projectPath = ""): PendingPiApproval {
  return { ...approval, deviceId, projectPath };
}

function parseApprovalArray(values: unknown[], expectedSessionId?: string): PiApproval[] | null {
  const approvals: PiApproval[] = [];
  const ids = new Set<string>();
  let sessionId = expectedSessionId;
  if (sessionId !== undefined && !validSessionId(sessionId)) return null;
  for (const value of values) {
    const approval = parsePiApproval(value);
    if (!approval || ids.has(approval.id)) return null;
    sessionId ||= approval.sessionId;
    if (approval.sessionId !== sessionId) return null;
    ids.add(approval.id);
    approvals.push(approval);
  }
  return approvals;
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && utf8Bytes(value) <= 256 && !/[\0\n\r\t /\\]/.test(value);
}

function validAbsoluteWirePath(value: string): boolean {
  if (!value || value.includes("\0") || /[\\/]$/.test(value)) return false;
  let tail = value;
  let minimumSegments = 0;
  if (/^[\\/]{2}/.test(value)) {
    tail = value.slice(2);
    minimumSegments = 2;
  } else if (value.startsWith("/")) {
    tail = value.slice(1);
  } else if (/^[A-Za-z]:[\\/]/.test(value)) {
    tail = value.slice(3);
  } else {
    return false;
  }
  const segments = tail.split(/[\\/]/);
  return segments.length >= minimumSegments && segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isExactRecord(value: unknown, allowed: ReadonlySet<string>): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.has(key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
