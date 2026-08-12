import {
  canUseIndexedDB,
  ATTACHMENT_PURGE_BARRIERS_STORE,
  GLOBAL_SCOPE_KEY,
  highResNow,
  openCodeMirrorDB,
  PROMPT_ATTACHMENT_DRAFTS_STORE,
  PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX,
  type IndexedDbPurgeSignal,
  publishIndexedDbPurgeSignal,
  subscribeToIndexedDbPurgeSignals,
} from "./indexedDbStorage";

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type AllowedAttachmentMimeType =
  (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number];

export const MAX_ATTACHMENT_FILES = 4;
export const MAX_ATTACHMENT_SIZE_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_AGGREGATE_BYTES = 20 * 1024 * 1024;

export const PROMPT_ATTACHMENT_DRAFT_SESSION_LIMIT = 20;
export const PROMPT_ATTACHMENT_DRAFT_TOTAL_BYTES_LIMIT = 128 * 1024 * 1024;
export const PROMPT_ATTACHMENT_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type AttachmentDraftFile = {
  name: string;
  size: number;
  type: AllowedAttachmentMimeType;
  lastModified: number;
  data: ArrayBuffer;
};

export type AttachmentDraftRecord = {
  key: string;
  ownerUserId: string;
  deviceId: string;
  sessionId: string;
  projectPath: string;
  files: AttachmentDraftFile[];
  token: string;
  updatedAt: number;
  expiresAt: number;
  totalBytes: number;
};

export type AttachmentDraftIdentity = {
  ownerUserId: string;
  deviceId: string;
  sessionId: string;
};

export type ExactDeleteStatus = "deleted" | "absent" | "superseded";

export type AuthorizationScopeSupersededResult = {
  superseded: boolean;
  affected: Array<{ deviceId: string; sessionId: string }>;
};

// Scope-aware generations: a write captures its relevant scopes
// (global, device, session, project) and rechecks them inside the writer
// chain. Each purge signal bumps only its exact scope -- session B bumps
// only session-B, project B bumps only project-B, etc. -- so an unrelated
// write on the same device continues unaffected. Cross-tab BroadcastChannel
// signals bump the same in-tab scopes the originating tab bumped, so a
// stale write enqueued before the broadcast still sees its relevant scopes
// advanced by the time its IDB transaction executes.
const GLOBAL_SCOPE = "global";
const scopeGenerations = new Map<string, number>();

// Authorization-scope generation: bumped whenever the authorization scope
// (project/session grants) changes for a device. An unauthorized-draft sweep
// captures the generation at call time and rechecks it inside its DB
// transaction: if a newer grant arrived between capture and execution, the
// sweep aborts (rolling back any cursor deletes already staged) rather than
// deleting a draft that is now authorized.
const authorizationScopeGenerations = new Map<string, number>();

function bumpScope(scope: string): number {
  const next = (scopeGenerations.get(scope) || 0) + 1;
  scopeGenerations.set(scope, next);
  return next;
}

function currentScope(scope: string): number {
  return scopeGenerations.get(scope) || 0;
}

function scopeKeys(deviceId: string, sessionId: string, projectPath: string, ownerUserId?: string): {
  global: string;
  device: string;
  deviceOwner: string;
  session: string;
  sessionOwner: string;
  project: string;
  projectOwner: string;
} {
  return {
    global: GLOBAL_SCOPE,
    device: `device:${deviceId}`,
    deviceOwner: ownerUserId ? `device:${deviceId}:${ownerUserId}` : "",
    session: sessionId ? `session:${deviceId}:${sessionId}` : "",
    sessionOwner: sessionId && ownerUserId ? `session:${deviceId}:${sessionId}:${ownerUserId}` : "",
    project: projectPath ? `project:${deviceId}:${projectPath}` : "",
    projectOwner: projectPath && ownerUserId ? `project:${deviceId}:${projectPath}:${ownerUserId}` : "",
  };
}

subscribeToIndexedDbPurgeSignals((signal) => {
  if (signal.scope === "global" || signal.scope === "attachment-cache-clear") {
    bumpScope(GLOBAL_SCOPE);
    return;
  }
  if (signal.scope === "device") {
    const owner = (signal as { ownerUserId?: string }).ownerUserId;
    if (owner) {
      bumpScope(`device:${signal.deviceId}:${owner}`);
    } else {
      bumpScope(`device:${signal.deviceId}`);
    }
    return;
  }
  if (signal.scope === "project") {
    const owner = (signal as { ownerUserId?: string }).ownerUserId;
    if (owner) {
      bumpScope(`project:${signal.deviceId}:${signal.projectPath}:${owner}`);
    } else {
      bumpScope(`project:${signal.deviceId}:${signal.projectPath}`);
    }
    return;
  }
  if (signal.scope === "session") {
    const owner = (signal as { ownerUserId?: string }).ownerUserId;
    if (owner) {
      bumpScope(`session:${signal.deviceId}:${signal.sessionId}:${owner}`);
    } else {
      bumpScope(`session:${signal.deviceId}:${signal.sessionId}`);
    }
    return;
  }
});

let writerChain: Promise<unknown> = Promise.resolve();
let lastPruneAt = 0;
const PRUNE_MIN_INTERVAL_MS = 60_000;

export function attachmentDraftKey(deviceId: string, sessionId: string): string {
  if (!deviceId || !sessionId) return "";
  return `${deviceId}:${sessionId}`;
}

export function createAttachmentDraftToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isValidMimeType(type: string): type is AllowedAttachmentMimeType {
  return (ALLOWED_ATTACHMENT_MIME_TYPES as readonly string[]).includes(type);
}

export function reconstructFile(draft: AttachmentDraftFile): File {
  return new File([new Blob([draft.data], { type: draft.type })], draft.name, {
    type: draft.type,
    lastModified: draft.lastModified,
  });
}

export function validateAttachmentFiles(files: File[]): {
  valid: File[];
  rejected: { file: File; reason: string }[];
} {
  const valid: File[] = [];
  const rejected: { file: File; reason: string }[] = [];
  const seen = new Set<string>();
  let aggregateBytes = 0;

  for (const file of files) {
    const dedupKey = `${file.name}:${file.size}:${file.lastModified}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (!isValidMimeType(file.type)) {
      rejected.push({ file, reason: "Unsupported file type" });
      continue;
    }
    if (file.size > MAX_ATTACHMENT_SIZE_BYTES) {
      rejected.push({ file, reason: "File too large" });
      continue;
    }
    if (valid.length >= MAX_ATTACHMENT_FILES) {
      rejected.push({ file, reason: "Too many files" });
      continue;
    }
    if (aggregateBytes + file.size > MAX_ATTACHMENT_AGGREGATE_BYTES) {
      rejected.push({ file, reason: "Aggregate size limit exceeded" });
      continue;
    }
    valid.push(file);
    aggregateBytes += file.size;
  }

  return { valid, rejected };
}

export async function readPromptAttachmentDraft(
  deviceId: string,
  sessionId: string,
  ownerUserId: string,
  projectPath: string = "",
): Promise<{ files: File[]; token: string; updatedAt: number } | null> {
  const key = attachmentDraftKey(deviceId, sessionId);
  if (!key || !canUseIndexedDB() || !ownerUserId) return null;
  const keys = scopeKeys(deviceId, sessionId, projectPath, ownerUserId);
  const startGlobal = currentScope(keys.global);
  const startDevice = currentScope(keys.device);
  const startDeviceOwner = currentScope(keys.deviceOwner);
  const startSession = currentScope(keys.session);
  const startSessionOwner = currentScope(keys.sessionOwner);
  const startProject = currentScope(keys.project);
  const startProjectOwner = currentScope(keys.projectOwner);
  const record = await readDraftRecord(key, projectPath, ownerUserId);
  if (currentScope(keys.global) !== startGlobal) return null;
  if (currentScope(keys.device) !== startDevice) return null;
  if (keys.deviceOwner && currentScope(keys.deviceOwner) !== startDeviceOwner) return null;
  if (currentScope(keys.session) !== startSession) return null;
  if (keys.sessionOwner && currentScope(keys.sessionOwner) !== startSessionOwner) return null;
  if (currentScope(keys.project) !== startProject) return null;
  if (keys.projectOwner && currentScope(keys.projectOwner) !== startProjectOwner) return null;
  if (!record) return null;
  // Owner mismatch: atomically delete the record only when both owner and
  // token still match — prevents deleting a record a new owner wrote between
  // the read and the delete. The owner check is keyed to the identity that
  // produced the record we read, so a newer write by a different owner is
  // left untouched (only the stale record we actually observed is eligible
  // for cleanup). Propagate errors so hook persistence error handling can
  // surface them rather than silently swallowing.
  if (record.ownerUserId !== ownerUserId) {
    await deleteDraftRecordAtomic(key, record.ownerUserId, record.token);
    return null;
  }
  // Expired: atomically delete the record only when the owner/token still
  // match the snapshot we read. A fresh cross-tab replacement writes with
  // a new token between our read and the would-be delete, so an
  // unconditional key delete would clobber it. The owner+token conditional
  // path leaves the newer record untouched and returns null/expired for
  // this read instead.
  if (record.expiresAt && record.expiresAt < Date.now()) {
    await deleteDraftRecordAtomic(key, record.ownerUserId, record.token).catch(() => undefined);
    return null;
  }
  return {
    files: record.files.map(reconstructFile),
    token: record.token,
    updatedAt: record.updatedAt,
  };
}

export function writePromptAttachmentDraft(
  deviceId: string,
  sessionId: string,
  ownerUserId: string,
  files: File[],
  projectPath: string,
  token: string,
): Promise<boolean> {
  const key = attachmentDraftKey(deviceId, sessionId);
  if (!key || !canUseIndexedDB() || !ownerUserId || (!token && files.length > 0)) {
    return Promise.resolve(false);
  }
  const keys = scopeKeys(deviceId, sessionId, projectPath, ownerUserId);
  const startGlobalScope = currentScope(keys.global);
  const startDeviceScope = currentScope(keys.device);
  const startDeviceOwnerScope = currentScope(keys.deviceOwner);
  const startSessionScope = currentScope(keys.session);
  const startSessionOwnerScope = currentScope(keys.sessionOwner);
  const startProjectScope = currentScope(keys.project);
  const startProjectOwnerScope = currentScope(keys.projectOwner);
  // Capture high-resolution operation time used to compare against durable
  // attachment barriers. Barriers at or after this time mean a purge happened
  // at or after the write was captured (same tab or another tab) and the
  // write must abort; barriers older than this time mean the write started
  // after the purge and is safe to commit. High resolution avoids the
  // equal-millisecond ambiguity of Date.now().
  const startWallClock = highResNow();
  const { valid } = validateAttachmentFiles(files);
  return enqueueWrite(async () => {
    if (currentScope(keys.global) !== startGlobalScope) return false;
    if (currentScope(keys.device) !== startDeviceScope) return false;
    if (keys.deviceOwner && currentScope(keys.deviceOwner) !== startDeviceOwnerScope) return false;
    if (currentScope(keys.session) !== startSessionScope) return false;
    if (keys.sessionOwner && currentScope(keys.sessionOwner) !== startSessionOwnerScope) return false;
    if (currentScope(keys.project) !== startProjectScope) return false;
    if (keys.projectOwner && currentScope(keys.projectOwner) !== startProjectOwnerScope) return false;
    const totalBytes = valid.reduce((sum, f) => sum + f.size, 0);
    const now = highResNow();
    const draftFiles = await Promise.all(
      valid.map(async (file) => {
        if (!isValidMimeType(file.type)) return null;
        const arrayBuffer = await file.slice(0, file.size, file.type).arrayBuffer();
        return {
          name: file.name,
          size: file.size,
          type: file.type,
          lastModified: file.lastModified,
          data: arrayBuffer,
        };
      })
    ).then((results) => results.filter((f): f is AttachmentDraftFile => f !== null));
    if (currentScope(keys.global) !== startGlobalScope) return false;
    if (currentScope(keys.device) !== startDeviceScope) return false;
    if (keys.deviceOwner && currentScope(keys.deviceOwner) !== startDeviceOwnerScope) return false;
    if (currentScope(keys.session) !== startSessionScope) return false;
    if (keys.sessionOwner && currentScope(keys.sessionOwner) !== startSessionOwnerScope) return false;
    if (currentScope(keys.project) !== startProjectScope) return false;
    if (keys.projectOwner && currentScope(keys.projectOwner) !== startProjectOwnerScope) return false;
    if (draftFiles.length === 0) {
      await deleteDraftRecord(key);
      return true;
    }
    const record: AttachmentDraftRecord = {
      key,
      ownerUserId,
      deviceId,
      sessionId,
      projectPath,
      files: draftFiles,
      token,
      updatedAt: now,
      expiresAt: now + PROMPT_ATTACHMENT_DRAFT_TTL_MS,
      totalBytes,
    };
    const ok = await putDraftRecordIfActive(record, startWallClock);
    if (ok) {
      const sinceLastPrune = now - lastPruneAt;
      if (sinceLastPrune > PRUNE_MIN_INTERVAL_MS) {
        lastPruneAt = now;
        void enqueueWrite(() =>
          runPrune(
            PROMPT_ATTACHMENT_DRAFT_SESSION_LIMIT,
            PROMPT_ATTACHMENT_DRAFT_TOTAL_BYTES_LIMIT,
          ),
        ).catch(() => undefined);
      }
    }
    return ok;
  });
}

export function deletePromptAttachmentDraftExact(
  identity: AttachmentDraftIdentity,
  token: string,
): Promise<ExactDeleteStatus> {
  const key = attachmentDraftKey(identity.deviceId, identity.sessionId);
  if (!key || !canUseIndexedDB() || !identity.ownerUserId || !token) {
    return Promise.resolve("absent");
  }
  return enqueueWrite(async () => {
    const status = await deleteDraftRecordAtomic(key, identity.ownerUserId, token);
    if (status === "deleted") {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: identity.deviceId,
        sessionId: identity.sessionId,
        ownerUserId: identity.ownerUserId,
        token,
        purgeAt: highResNow(),
      });
    }
    return status;
  });
}

export function deletePromptAttachmentDraftsForSession(
  deviceId: string,
  sessionId: string,
  ownerUserId?: string,
): Promise<void> {
  const key = attachmentDraftKey(deviceId, sessionId);
  if (!key) return Promise.resolve();
  const barrierCreatedAt = highResNow();
  if (!canUseIndexedDB()) return Promise.resolve();
  // No cross-tab session signal here. This function is only called from
  // `purgeSessionData`, which already calls `deleteCachedSessionMessages`
  // first; that path emits the session signal. Emitting again would
  // duplicate the full signal and regress store/resource behavior.
  return enqueueWrite(async () => {
    await deleteDraftRecord(key, deviceId, sessionId, barrierCreatedAt, ownerUserId);
  });
}

export function deletePromptAttachmentDraftsForDevice(
  deviceId: string,
  ownerUserId?: string,
): Promise<void> {
  if (!deviceId) return Promise.resolve();
  const barrierCreatedAt = highResNow();
  if (!canUseIndexedDB()) return Promise.resolve();
  const prefix = `${deviceId}:`;
  // No cross-tab device signal here. Called only from `purgeDeviceData`,
  // which already calls `deleteCachedDeviceSessionMessages` first; that path
  // emits the device signal. Emitting again would duplicate the full signal
  // and regress store/resource behavior.
  return enqueueWrite(async () => {
    await deleteDeviceDraftRecords(prefix, deviceId, barrierCreatedAt, ownerUserId);
  });
}

export function deletePromptAttachmentDraftsForProject(
  deviceId: string,
  projectPath: string,
  ownerUserId?: string,
): Promise<string[]> {
  if (!deviceId || !projectPath || !canUseIndexedDB()) return Promise.resolve([]);
  const barrierCreatedAt = highResNow();
  return enqueueWrite(async () => {
    const sessionIds = await deleteProjectDraftRecordsWithBarriers(deviceId, projectPath, barrierCreatedAt, ownerUserId);
    publishIndexedDbPurgeSignal({
      scope: "project",
      deviceId,
      projectPath,
      ownerUserId,
      purgeAt: barrierCreatedAt,
    });
    for (const sessionId of sessionIds) {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId,
        sessionId,
        projectPath,
        ownerUserId,
        purgeAt: barrierCreatedAt,
      });
    }
    return sessionIds;
  });
}

export type AuthorizedProjectEntry = { deviceId: string; directory: string };

export type AuthorizedSessionEntry = { deviceId: string; sessionId: string };

// Authorization-aware retention sweep: deletes/tombstones current-owner
// drafts that are not covered by any grant.
//
// - Project-level grants authorize every draft in their directory.
// - Session-level grants authorize only exact (deviceId, sessionId) records.
// - A session-only grant never authorizes other drafts in the same directory.
// - Propagating created sessions are preserved as exact authorized sessions.
//
// This is a retention sweep, not a project purge: the authorized entries are
// the ones being kept, so it never publishes a `project` purge signal. It
// emits only per-session signals for the records it actually removed.
//
// Authorization-scope supersession: the caller captures the authorization
// generation at call time, and the DB operation rechecks it inside its
// transaction. If the generation changed (a new grant arrived between enqueue
// and execution), the transaction aborts and returns `{ superseded: true }`
// with an empty affected list, so a current snapshot can retry/run. A
// superseded sweep does NOT write tombstones or emit session signals.
export function deleteUnauthorizedProjectAttachmentDrafts(
  deviceId: string,
  scope: {
    authorizedProjects: AuthorizedProjectEntry[];
    authorizedSessions: AuthorizedSessionEntry[];
  },
  ownerUserId?: string,
): Promise<AuthorizationScopeSupersededResult> {
  if (!deviceId || !canUseIndexedDB()) return Promise.resolve({ superseded: false, affected: [] });
  const barrierCreatedAt = highResNow();
  const capturedAuthGeneration = getAuthorizationScopeGeneration(deviceId);
  const authorizedDirs = new Set(
    scope.authorizedProjects.filter((p) => p.deviceId === deviceId && p.directory).map((p) => p.directory),
  );
  const authorizedSessionKeys = new Set(
    scope.authorizedSessions
      .filter((s) => s.deviceId === deviceId && s.sessionId)
      .map((s) => attachmentDraftKey(s.deviceId, s.sessionId)),
  );
  return enqueueWrite(async () => {
    const result = await deleteUnauthorizedProjectDraftRecords(
      deviceId,
      authorizedDirs,
      authorizedSessionKeys,
      ownerUserId,
      barrierCreatedAt,
      capturedAuthGeneration,
    );
    if (result.superseded) return { superseded: true, affected: [] };
    for (const { sessionId } of result.affected) {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId,
        sessionId,
        ...(ownerUserId ? { ownerUserId } : {}),
        purgeAt: barrierCreatedAt,
      });
    }
    return { superseded: false, affected: result.affected };
  });
}

export function clearAllPromptAttachmentDrafts(): Promise<void> {
  const barrierCreatedAt = highResNow();
  if (!canUseIndexedDB()) {
    publishIndexedDbPurgeSignal({ scope: "global", purgeAt: barrierCreatedAt });
    return Promise.resolve();
  }
  return enqueueWrite(async () => {
    await clearDraftStore(barrierCreatedAt);
    publishIndexedDbPurgeSignal({ scope: "global", purgeAt: barrierCreatedAt });
  });
}

export function clearAttachmentDraftsForCache(): Promise<void> {
  const barrierCreatedAt = highResNow();
  if (!canUseIndexedDB()) {
    publishIndexedDbPurgeSignal({ scope: "attachment-cache-clear", purgeAt: barrierCreatedAt });
    return Promise.resolve();
  }
  return enqueueWrite(async () => {
    await clearDraftStore(barrierCreatedAt);
    // Layer-specific signal: emitted only AFTER this layer's transaction
    // commits. The message cache layer publishes its own message-cache-clear
    // signal after its own commit, so a partial failure never cross-invalidates
    // the other layer's in-memory state.
    publishIndexedDbPurgeSignal({ scope: "attachment-cache-clear", purgeAt: barrierCreatedAt });
  });
}

export async function prunePromptAttachmentDrafts(
  sessionLimit: number = PROMPT_ATTACHMENT_DRAFT_SESSION_LIMIT,
  totalBytesLimit: number = PROMPT_ATTACHMENT_DRAFT_TOTAL_BYTES_LIMIT,
): Promise<void> {
  if (!canUseIndexedDB()) return;
  await enqueueWrite(() =>
    runPrune(Math.max(0, sessionLimit), Math.max(0, totalBytesLimit)),
  );
}

export async function getPromptAttachmentDraftStats() {
  if (!canUseIndexedDB())
    return {
      available: false,
      sessionCount: 0,
      totalBytes: 0,
      updatedAt: 0,
    };
  try {
    const records = await readAllDraftRecords();
    return records.reduce(
      (stats, record) => ({
        available: true,
        sessionCount: stats.sessionCount + 1,
        totalBytes: stats.totalBytes + (record.totalBytes || 0),
        updatedAt: Math.max(stats.updatedAt, record.updatedAt || 0),
      }),
      { available: true, sessionCount: 0, totalBytes: 0, updatedAt: 0 },
    );
  } catch {
    return {
      available: false,
      sessionCount: 0,
      totalBytes: 0,
      updatedAt: 0,
    };
  }
}

export async function flushPromptAttachmentDraftWrites(): Promise<void> {
  await writerChain;
}

export function resetPromptAttachmentDraftStateForTests(): void {
  scopeGenerations.clear();
  authorizationScopeGenerations.clear();
  writerChain = Promise.resolve();
  lastPruneAt = 0;
}

// --- Authorization-scope generation API ---
//
// The authorization scope (which projects/sessions the current user is
// authorized to see) can change between the moment a sweep is enqueued and
// the moment its IDB transaction executes. A draft that was unauthorized at
// enqueue time may be authorized by the time the cursor runs (a grant arrived
// via a resource-list refresh). The sweep must abort in that case.
//
// The caller bumps the device's authorization-scope generation whenever it
// establishes a new authoritative authorization snapshot (resource lists
// refresh, grants arrive). The sweep captures the generation at call time
// and rechecks it inside its transaction. If they differ, the transaction
// aborts and returns `{ superseded: true }` with an empty affected list.

export function bumpAuthorizationScopeGeneration(deviceId: string): void {
  if (!deviceId) return;
  authorizationScopeGenerations.set(
    deviceId,
    (authorizationScopeGenerations.get(deviceId) || 0) + 1,
  );
}

export function getAuthorizationScopeGeneration(deviceId: string): number {
  return authorizationScopeGenerations.get(deviceId) || 0;
}

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const promise = writerChain.then(task).catch((err) => {
    throw err;
  });
  writerChain = promise.catch(() => undefined);
  return promise;
}

async function readDraftRecord(
  key: string,
  projectPath: string = "",
  ownerUserId: string = "",
): Promise<AttachmentDraftRecord | undefined> {
  const db = await openCodeMirrorDB();
  return new Promise<AttachmentDraftRecord | undefined>((resolve, reject) => {
    const transaction = db.transaction(
      [PROMPT_ATTACHMENT_DRAFTS_STORE, ATTACHMENT_PURGE_BARRIERS_STORE],
      "readonly",
    );
    const deviceId = key.split(":", 1)[0];
    const sessionId = key.slice(deviceId.length + 1) || "";
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const globalBarrierReq = barrierStore.get(GLOBAL_SCOPE_KEY);
    const deviceBarrierReq = barrierStore.get(`device:${deviceId}`);
    const deviceOwnerBarrierReq = ownerUserId
      ? barrierStore.get(`device:${deviceId}:${ownerUserId}`)
      : null;
    const sessionBarrierReq = barrierStore.get(`session:${deviceId}:${sessionId}`);
    const projectBarrierReq = projectPath
      ? barrierStore.get(`project:${deviceId}:${projectPath}`)
      : null;
    const projectOwnerBarrierReq = projectPath && ownerUserId
      ? barrierStore.get(`project:${deviceId}:${projectPath}:${ownerUserId}`)
      : null;
    const sessionOwnerBarrierReq = ownerUserId
      ? barrierStore.get(`session:${deviceId}:${sessionId}:${ownerUserId}`)
      : null;
    const recordRequest = transaction
      .objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE)
      .get(key);
    let settled = false;
    const settle = (error?: Error | null, result?: AttachmentDraftRecord | undefined) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(result);
    };
    recordRequest.onerror = () =>
      settle(recordRequest.error || new Error("IndexedDB attachment draft read failed"));
    transaction.oncomplete = () => {
      const record = recordRequest.result as AttachmentDraftRecord | undefined;
      if (!record) {
        settle(null, undefined);
        return;
      }
      const globalBarrier = globalBarrierReq.result as { createdAt: number } | undefined;
      const deviceBarrier = deviceBarrierReq.result as { createdAt: number } | undefined;
      const deviceOwnerBarrier = deviceOwnerBarrierReq?.result as { createdAt: number } | undefined;
      const sessionBarrier = sessionBarrierReq.result as { createdAt: number } | undefined;
      const projectBarrier = projectBarrierReq?.result as { createdAt: number } | undefined;
      const projectOwnerBarrier = projectOwnerBarrierReq?.result as { createdAt: number } | undefined;
      const sessionOwnerBarrier = sessionOwnerBarrierReq?.result as { createdAt: number } | undefined;
      const recordTime = record.updatedAt || 0;
      if (globalBarrier && globalBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (deviceBarrier && deviceBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (deviceOwnerBarrier && deviceOwnerBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (sessionBarrier && sessionBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (projectBarrier && projectBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (projectOwnerBarrier && projectOwnerBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      if (sessionOwnerBarrier && sessionOwnerBarrier.createdAt >= recordTime) {
        settle(null, undefined);
        return;
      }
      settle(null, record);
    };
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft read transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft read transaction aborted"));
  });
}

async function readAllDraftRecords(): Promise<AttachmentDraftRecord[]> {
  const db = await openCodeMirrorDB();
  return new Promise<AttachmentDraftRecord[]>((resolve, reject) => {
    const transaction = db.transaction(PROMPT_ATTACHMENT_DRAFTS_STORE, "readonly");
    const request = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE).getAll();
    let settled = false;
    const settle = (error?: Error | null, result?: AttachmentDraftRecord[]) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(result || []);
    };
    request.onerror = () =>
      settle(request.error || new Error("IndexedDB attachment draft read-all failed"));
    transaction.oncomplete = () => settle(null, request.result as AttachmentDraftRecord[]);
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft read-all transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft read-all transaction aborted"));
  });
}

async function putDraftRecordIfActive(
  record: AttachmentDraftRecord,
  startWallClock: number,
): Promise<boolean> {
  const db = await openCodeMirrorDB();
  return new Promise<boolean>((resolve, reject) => {
    const transaction = db.transaction(
      [
        PROMPT_ATTACHMENT_DRAFTS_STORE,
        ATTACHMENT_PURGE_BARRIERS_STORE,
      ],
      "readwrite",
    );
    const draftStore = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const existingRecord = draftStore.get(record.key);
    const globalBarrierReq = barrierStore.get(GLOBAL_SCOPE_KEY);
    const deviceBarrierReq = barrierStore.get(`device:${record.deviceId}`);
    const deviceOwnerBarrierReq = record.ownerUserId
      ? barrierStore.get(`device:${record.deviceId}:${record.ownerUserId}`)
      : null;
    const sessionBarrierReq = barrierStore.get(`session:${record.deviceId}:${record.sessionId}`);
    const sessionOwnerBarrierReq = barrierStore.get(
      `session:${record.deviceId}:${record.sessionId}:${record.ownerUserId}`,
    );
    const projectBarrierKey = record.projectPath
      ? `project:${record.deviceId}:${record.projectPath}`
      : "";
    const projectBarrierReq = projectBarrierKey
      ? barrierStore.get(projectBarrierKey)
      : null;
    const projectOwnerBarrierKey = record.projectPath
      ? `project:${record.deviceId}:${record.projectPath}:${record.ownerUserId}`
      : "";
    const projectOwnerBarrierReq = projectOwnerBarrierKey
      ? barrierStore.get(projectOwnerBarrierKey)
      : null;
    let wrote = false;
    let existingChecked = false;
    let globalChecked = false;
    let deviceChecked = false;
    let deviceOwnerChecked = !deviceOwnerBarrierReq;
    let sessionChecked = false;
    let sessionOwnerChecked = false;
    let projectChecked = !projectBarrierReq;
    let projectOwnerChecked = !projectOwnerBarrierReq;
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(wrote);
    };
    const write = () => {
      if (
        !existingChecked ||
        !globalChecked ||
        !deviceChecked ||
        !deviceOwnerChecked ||
        !sessionChecked ||
        !sessionOwnerChecked ||
        !projectChecked ||
        !projectOwnerChecked
      ) return;
      const existing = existingRecord.result as AttachmentDraftRecord | undefined;
      if (existing && existing.ownerUserId !== record.ownerUserId) return;
      const globalBarrier = globalBarrierReq.result as { createdAt: number } | undefined;
      const deviceBarrier = deviceBarrierReq.result as { createdAt: number } | undefined;
      const deviceOwnerBarrier = deviceOwnerBarrierReq?.result as { createdAt: number } | undefined;
      const sessionBarrier = sessionBarrierReq.result as { createdAt: number } | undefined;
      const sessionOwnerBarrier = sessionOwnerBarrierReq.result as { createdAt: number } | undefined;
      const projectBarrier = projectBarrierReq?.result as { createdAt: number } | undefined;
      const projectOwnerBarrier = projectOwnerBarrierReq?.result as { createdAt: number } | undefined;
      const aborted =
        (globalBarrier && globalBarrier.createdAt >= startWallClock) ||
        (deviceBarrier && deviceBarrier.createdAt >= startWallClock) ||
        (deviceOwnerBarrier && deviceOwnerBarrier.createdAt >= startWallClock) ||
        (sessionBarrier && sessionBarrier.createdAt >= startWallClock) ||
        (sessionOwnerBarrier && sessionOwnerBarrier.createdAt >= startWallClock) ||
        (projectBarrier && projectBarrier.createdAt >= startWallClock) ||
        (projectOwnerBarrier && projectOwnerBarrier.createdAt >= startWallClock);
      if (aborted) return;
      draftStore.put(record);
      wrote = true;
    };
    existingRecord.onsuccess = () => {
      existingChecked = true;
      write();
    };
    existingRecord.onerror = () =>
      settle(existingRecord.error || new Error("IndexedDB existing record lookup failed"));
    globalBarrierReq.onsuccess = () => {
      globalChecked = true;
      write();
    };
    globalBarrierReq.onerror = () =>
      settle(globalBarrierReq.error || new Error("IndexedDB global barrier lookup failed"));
    deviceBarrierReq.onsuccess = () => {
      deviceChecked = true;
      write();
    };
    deviceBarrierReq.onerror = () =>
      settle(deviceBarrierReq.error || new Error("IndexedDB device barrier lookup failed"));
    sessionBarrierReq.onsuccess = () => {
      sessionChecked = true;
      write();
    };
    sessionBarrierReq.onerror = () =>
      settle(sessionBarrierReq.error || new Error("IndexedDB session barrier lookup failed"));
    sessionOwnerBarrierReq.onsuccess = () => {
      sessionOwnerChecked = true;
      write();
    };
    sessionOwnerBarrierReq.onerror = () =>
      settle(sessionOwnerBarrierReq.error || new Error("IndexedDB session owner barrier lookup failed"));
    if (deviceOwnerBarrierReq) {
      deviceOwnerBarrierReq.onsuccess = () => {
        deviceOwnerChecked = true;
        write();
      };
      deviceOwnerBarrierReq.onerror = () =>
        settle(
          deviceOwnerBarrierReq.error || new Error("IndexedDB device owner barrier lookup failed"),
        );
    }
    if (projectBarrierReq) {
      projectBarrierReq.onsuccess = () => {
        projectChecked = true;
        write();
      };
      projectBarrierReq.onerror = () =>
        settle(projectBarrierReq.error || new Error("IndexedDB project barrier lookup failed"));
    }
    if (projectOwnerBarrierReq) {
      projectOwnerBarrierReq.onsuccess = () => {
        projectOwnerChecked = true;
        write();
      };
      projectOwnerBarrierReq.onerror = () =>
        settle(projectOwnerBarrierReq.error || new Error("IndexedDB project owner barrier lookup failed"));
    }
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft write transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft write transaction aborted"));
  });
}

async function deleteDraftRecordAtomic(
  key: string,
  ownerUserId: string,
  token: string,
): Promise<ExactDeleteStatus> {
  const db = await openCodeMirrorDB();
  return new Promise<ExactDeleteStatus>((resolve, reject) => {
    const transaction = db.transaction(PROMPT_ATTACHMENT_DRAFTS_STORE, "readwrite");
    const store = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const getRequest = store.get(key);
    let status: ExactDeleteStatus = "absent";
    getRequest.onsuccess = () => {
      const record = getRequest.result as AttachmentDraftRecord | undefined;
      if (!record) {
        status = "absent";
        return;
      }
      if (record.ownerUserId === ownerUserId && record.token === token) {
        store.delete(key);
        status = "deleted";
      } else {
        status = "superseded";
      }
    };
    getRequest.onerror = () =>
      reject(getRequest.error || new Error("IndexedDB attachment draft conditional delete read failed"));
    transaction.oncomplete = () => {
      db.close();
      resolve(status);
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB attachment draft conditional delete transaction error"));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB attachment draft conditional delete transaction aborted"));
    };
  });
}

async function deleteDraftRecord(
  key: string,
  deviceId = "",
  sessionId = "",
  barrierCreatedAt = highResNow(),
  ownerUserId: string = "",
): Promise<void> {
  const db = await openCodeMirrorDB();
  return new Promise<void>((resolve, reject) => {
    const stores = [PROMPT_ATTACHMENT_DRAFTS_STORE];
    const wantsBarrier = Boolean(deviceId && sessionId);
    if (wantsBarrier) stores.push(ATTACHMENT_PURGE_BARRIERS_STORE);
    const transaction = db.transaction(stores, "readwrite");
    const draftStore = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const recordRequest = draftStore.get(key);
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve();
    };
    recordRequest.onsuccess = () => {
      const record = recordRequest.result as AttachmentDraftRecord | undefined;
      if (!record) return;
      if (ownerUserId && record.ownerUserId !== ownerUserId) return;
      if (record.updatedAt > barrierCreatedAt) return;
      draftStore.delete(key);
    };
    recordRequest.onerror = () =>
      settle(recordRequest.error || new Error("IndexedDB attachment draft lookup failed"));
    if (wantsBarrier) {
      const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
      if (ownerUserId) {
        const ownerBarrierKey = `session:${deviceId}:${sessionId}:${ownerUserId}`;
        barrierStore.get(ownerBarrierKey).onsuccess = (event) => {
          const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
          if (!existing || existing.createdAt < barrierCreatedAt) {
            barrierStore.put({ createdAt: barrierCreatedAt }, ownerBarrierKey);
          }
        };
      } else {
        const barrierKey = `session:${deviceId}:${sessionId}`;
        barrierStore.get(barrierKey).onsuccess = (event) => {
          const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
          if (!existing || existing.createdAt < barrierCreatedAt) {
            barrierStore.put({ createdAt: barrierCreatedAt }, barrierKey);
          }
        };
      }
    }
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft delete failed"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft delete aborted"));
  });
}

async function deleteDeviceDraftRecords(
  prefix: string,
  deviceId: string,
  barrierCreatedAt: number,
  ownerUserId: string = "",
): Promise<void> {
  const db = await openCodeMirrorDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [PROMPT_ATTACHMENT_DRAFTS_STORE, ATTACHMENT_PURGE_BARRIERS_STORE],
      "readwrite",
    );
    const draftStore = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const deviceBarrierKey = `device:${deviceId}`;
    const deviceOwnerBarrierKey = ownerUserId ? `device:${deviceId}:${ownerUserId}` : "";
    const primaryDeviceBarrierKey = deviceOwnerBarrierKey || deviceBarrierKey;
    const primaryDeviceBarrierReq = barrierStore.get(primaryDeviceBarrierKey);
    primaryDeviceBarrierReq.onsuccess = () => {
      const existing = primaryDeviceBarrierReq.result as { createdAt: number } | undefined;
      if (!existing || existing.createdAt < barrierCreatedAt) {
        barrierStore.put({ createdAt: barrierCreatedAt }, primaryDeviceBarrierKey);
      }
    };
    primaryDeviceBarrierReq.onerror = () =>
      settle(primaryDeviceBarrierReq.error || new Error("IndexedDB device barrier read failed"));
    const request = draftStore.openCursor();
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve();
    };
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (String(cursor.key).startsWith(prefix)) {
        const record = cursor.value as AttachmentDraftRecord;
        if (ownerUserId && record.ownerUserId !== ownerUserId) {
          cursor.continue();
          return;
        }
        if (record.updatedAt > barrierCreatedAt) {
          cursor.continue();
          return;
        }
        if (ownerUserId) {
          const sessionOwnerBarrierKey = `session:${deviceId}:${record.sessionId}:${ownerUserId}`;
          barrierStore.get(sessionOwnerBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionOwnerBarrierKey);
            }
          };
        } else {
          const sessionBarrierKey = `session:${deviceId}:${record.sessionId}`;
          barrierStore.get(sessionBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionBarrierKey);
            }
          };
        }
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () =>
      settle(request.error || new Error("IndexedDB device draft cursor failed"));
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB device draft delete transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB device draft delete transaction aborted"));
  });
}

async function deleteProjectDraftRecordsWithBarriers(
  deviceId: string,
  projectPath: string,
  barrierCreatedAt: number,
  ownerUserId?: string,
): Promise<string[]> {
  const db = await openCodeMirrorDB();
  return new Promise<string[]>((resolve, reject) => {
    const transaction = db.transaction(
      [PROMPT_ATTACHMENT_DRAFTS_STORE, ATTACHMENT_PURGE_BARRIERS_STORE],
      "readwrite",
    );
    const draftStore = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const projectBarrierKey = ownerUserId
      ? `project:${deviceId}:${projectPath}:${ownerUserId}`
      : `project:${deviceId}:${projectPath}`;
    const projectBarrierReq = barrierStore.get(projectBarrierKey);
    projectBarrierReq.onsuccess = () => {
      const existing = projectBarrierReq.result as { createdAt: number } | undefined;
      if (!existing || existing.createdAt < barrierCreatedAt) {
        barrierStore.put({ createdAt: barrierCreatedAt }, projectBarrierKey);
      }
    };
    projectBarrierReq.onerror = () =>
      settle(projectBarrierReq.error || new Error("IndexedDB project barrier read failed"));
    const request = draftStore.openCursor();
    const sessionIds: string[] = [];
    let settled = false;
    const settle = (error?: Error | null, result?: string[]) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(result || []);
    };
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as AttachmentDraftRecord;
      if (record.deviceId === deviceId && record.projectPath === projectPath) {
        if (ownerUserId && record.ownerUserId !== ownerUserId) {
          cursor.continue();
          return;
        }
        if (record.updatedAt > barrierCreatedAt) {
          cursor.continue();
          return;
        }
        sessionIds.push(record.sessionId);
        if (ownerUserId) {
          const sessionOwnerBarrierKey = `session:${deviceId}:${record.sessionId}:${ownerUserId}`;
          barrierStore.get(sessionOwnerBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionOwnerBarrierKey);
            }
          };
        } else {
          const sessionBarrierKey = `session:${deviceId}:${record.sessionId}`;
          barrierStore.get(sessionBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionBarrierKey);
            }
          };
        }
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () =>
      settle(request.error || new Error("IndexedDB project draft cursor failed"));
    transaction.oncomplete = () => settle(null, sessionIds);
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB project draft delete transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB project draft delete transaction aborted"));
  });
}

async function deleteUnauthorizedProjectDraftRecords(
  deviceId: string,
  authorizedDirectories: Set<string>,
  authorizedSessionKeys: Set<string>,
  ownerUserId: string | undefined,
  barrierCreatedAt: number,
  capturedAuthGeneration: number,
): Promise<AuthorizationScopeSupersededResult> {
  const db = await openCodeMirrorDB();
  return new Promise<AuthorizationScopeSupersededResult>((resolve, reject) => {
    const transaction = db.transaction(
      [PROMPT_ATTACHMENT_DRAFTS_STORE, ATTACHMENT_PURGE_BARRIERS_STORE],
      "readwrite",
    );
    const draftStore = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const request = draftStore.openCursor();
    const affected: Array<{ deviceId: string; sessionId: string }> = [];
    let superseded = false;
    let settled = false;
    const settle = (
      error?: Error | null,
      result?: AuthorizationScopeSupersededResult,
    ) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve(result || { superseded: false, affected: [] });
    };
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        if (capturedAuthGeneration !== getAuthorizationScopeGeneration(deviceId)) {
          superseded = true;
          try {
            transaction.abort();
          } catch {
          }
          return;
        }
        return;
      }
      const record = cursor.value as AttachmentDraftRecord;
      if (record.deviceId !== deviceId) {
        cursor.continue();
        return;
      }
      if (ownerUserId && record.ownerUserId !== ownerUserId) {
        cursor.continue();
        return;
      }
      if (record.updatedAt > barrierCreatedAt) {
        cursor.continue();
        return;
      }
      const directoryAuthorized = authorizedDirectories.has(record.projectPath);
      const sessionAuthorized = authorizedSessionKeys.has(record.key);
      if (!directoryAuthorized && !sessionAuthorized) {
        affected.push({ deviceId: record.deviceId, sessionId: record.sessionId });
        if (ownerUserId) {
          const sessionOwnerBarrierKey = `session:${deviceId}:${record.sessionId}:${ownerUserId}`;
          barrierStore.get(sessionOwnerBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionOwnerBarrierKey);
            }
          };
        } else {
          const sessionBarrierKey = `session:${deviceId}:${record.sessionId}`;
          barrierStore.get(sessionBarrierKey).onsuccess = (event) => {
            const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
            if (!existing || existing.createdAt < barrierCreatedAt) {
              barrierStore.put({ createdAt: barrierCreatedAt }, sessionBarrierKey);
            }
          };
        }
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () =>
      settle(request.error || new Error("IndexedDB unauthorized project draft cursor failed"));
    transaction.oncomplete = () => {
      if (superseded) {
        settle(null, { superseded: true, affected: [] });
        return;
      }
      settle(null, { superseded: false, affected });
    };
    transaction.onerror = () => {
      if (superseded) {
        settle(null, { superseded: true, affected: [] });
        return;
      }
      settle(transaction.error || new Error("IndexedDB unauthorized project draft delete transaction error"));
    };
    transaction.onabort = () => {
      if (superseded) {
        settle(null, { superseded: true, affected: [] });
        return;
      }
      settle(transaction.error || new Error("IndexedDB unauthorized project draft delete transaction aborted"));
    };
  });
}

async function clearDraftStore(barrierCreatedAt: number): Promise<void> {
  const db = await openCodeMirrorDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [PROMPT_ATTACHMENT_DRAFTS_STORE, ATTACHMENT_PURGE_BARRIERS_STORE],
      "readwrite",
    );
    transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE).clear();
    const barrierStore = transaction.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    barrierStore.get(GLOBAL_SCOPE_KEY).onsuccess = (event) => {
      const existing = (event.target as IDBRequest<{ createdAt: number } | undefined>).result;
      if (!existing || existing.createdAt < barrierCreatedAt) {
        barrierStore.put({ createdAt: barrierCreatedAt }, GLOBAL_SCOPE_KEY);
      }
    };
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB attachment draft clear failed"));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB attachment draft clear aborted"));
    };
  });
}

async function runPrune(sessionLimit: number, totalBytesLimit: number): Promise<void> {
  const db = await openCodeMirrorDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(PROMPT_ATTACHMENT_DRAFTS_STORE, "readwrite");
    const store = transaction.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE);
    const index = store.index(PROMPT_ATTACHMENT_DRAFTS_UPDATED_AT_INDEX);
    const records: AttachmentDraftRecord[] = [];
    const now = Date.now();
    let settled = false;
    const settle = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      db.close();
      if (error) reject(error);
      else resolve();
    };
    const cursorRequest = index.openCursor(null, "next");
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        pruneRecordsInStore(store, records, sessionLimit, totalBytesLimit, now);
        return;
      }
      records.push(cursor.value as AttachmentDraftRecord);
      cursor.continue();
    };
    cursorRequest.onerror = () =>
      settle(cursorRequest.error || new Error("IndexedDB attachment draft prune cursor failed"));
    transaction.oncomplete = () => settle();
    transaction.onerror = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft prune transaction error"));
    transaction.onabort = () =>
      settle(transaction.error || new Error("IndexedDB attachment draft prune transaction aborted"));
  });
}

function pruneRecordsInStore(
  store: IDBObjectStore,
  records: AttachmentDraftRecord[],
  sessionLimit: number,
  totalBytesLimit: number,
  now: number,
): void {
  for (const record of records) {
    if (record.expiresAt && record.expiresAt < now) {
      store.delete(record.key);
    }
  }
  const remaining = records.filter((r) => !r.expiresAt || r.expiresAt >= now);
  const remainingBytes = remaining.reduce((sum, r) => sum + (r.totalBytes || 0), 0);
  let excessCount = Math.max(0, remaining.length - sessionLimit);
  let excessBytes = Math.max(0, remainingBytes - totalBytesLimit);
  if (excessCount === 0 && excessBytes === 0) return;
  for (const record of remaining) {
    if (excessCount <= 0 && excessBytes <= 0) break;
    store.delete(record.key);
    excessCount--;
    excessBytes -= record.totalBytes || 0;
  }
}
