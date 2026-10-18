import { decodeCompressedValues } from "./compressedValue";
import { DirectTransportUnavailableError, closeAllDirectTransports, closeDirectTransport, directTransportLevel, isEligibleDirectRequest, tryDirectOpencode, tryDirectPi, type DirectLevel, type DirectPayload } from "./directTransport";
import { parsePiApprovalList } from "./piApproval";
import { useWebStore } from "./store";

export type BackendKind = "opencode" | "pi" | "hybrid";

// supportsOpenCode/supportsPi mirror packages/protocol for the Web bundle,
// which does not import the protocol package. A missing/legacy backendKind
// defaults to opencode (ADR-0049 compatibility).
export function supportsOpenCode(kind: BackendKind | undefined): boolean {
  return kind === undefined || kind === "opencode" || kind === "hybrid";
}

export function supportsPi(kind: BackendKind | undefined): boolean {
  return kind === "pi" || kind === "hybrid";
}

export type Device = {
  id: string;
  name: string;
  ownerUserId?: string;
  accessRole?: "owner" | "operator" | "viewer";
  backendKind?: BackendKind;
  revoked: boolean;
  online: boolean;
  createdAt: string;
};

export type Session = {
  id: string;
  accessRole?: ResourceAccessRole;
  parentID?: string;
  parentId?: string;
  parent_id?: string;
  title?: string;
  directory?: string;
  projectID?: string;
  // Pi 会话目录返回的实时元数据，OpenCode 会话不设置。
  messageCount?: number;
  sizeBytes?: number;
  updatedAt?: string;
  seenAt?: string;
  createdAt?: string;
  time?: number | { updated?: number; created?: number };
  lastActivityTime?: number;
  preferenceState?: "normal" | "starred" | "archived";
  cached?: boolean;
  cost?: number;
  tokens?: TokenUsage;
  model?: { id?: string; providerID?: string; variant?: string };
};

export type SessionCatalogCard = Session & {
  projectId?: string;
  lastActivityAt?: string;
  status?: {
    type?: "idle" | "busy" | "retry" | "attention";
    attempt?: number;
    message?: string;
    next?: number;
  };
};

export type ProjectSessionCatalog = {
  items: Array<
    SessionCatalogCard & {
      preferenceState?: Session["preferenceState"];
      cached?: boolean;
    }
  >;
  nextCursor?: string;
  catalogRevision: string;
  preferenceRevision: string | number;
  archivedCount?: number;
  truncated: boolean;
};

export type SessionPreference = "normal" | "starred" | "archived";

export type Todo = {
  id: string;
  content: string;
  status: string;
  priority: string;
};

export type TokenUsage = {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
};

export type ModelLimit = {
  name?: string;
  context?: number;
  output?: number;
};

export type ModelLimits = Record<string, ModelLimit>;

export type ModelInfo = {
  key: string;
  providerID: string;
  providerName?: string;
  modelID: string;
  name?: string;
  context?: number;
  output?: number;
  attachment?: boolean;
  reasoning?: boolean;
  temperature?: boolean;
  toolCall?: boolean;
  status?: string;
  inputModalities?: string[];
  outputModalities?: string[];
};

export type FilePartInput = {
  type: "file";
  mime: string;
  filename?: string;
  url: string;
};

export type OpencodeProject = {
  id: string;
  worktree: string;
  title?: string;
  accessRole?: ResourceAccessRole;
  vcsDir?: string;
  vcs?: string;
  lastActivityAt?: string;
  lastActivityTime?: number;
  time?: {
    created?: number;
    initialized?: number;
  };
  sessionStatuses?: Record<string, "busy" | "retry" | "attention" | "idle">;
  mainSessionIDs?: string[];
};

export type CurrentUser = {
  id: string;
  username: string;
  email?: string;
  role: string;
  disabled?: boolean;
  emailVerified?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type CloudNotificationTarget = { deviceId?: string; projectPath?: string; sessionID?: string; messageID?: string };
export type CloudNotification = {
  id: string;
  sourceKey: string;
  kind: "info" | "success" | "warning" | "error";
  title: string;
  message: string;
  color?: string;
  target?: CloudNotificationTarget;
  readAt?: string;
  deletedAt?: string;
  createdRevision: number;
  createdAt: string;
};
export type CreateCloudNotification = Omit<CloudNotification, "id" | "readAt" | "deletedAt" | "createdRevision" | "createdAt">;

export type AdminUser = {
  id: string;
  username: string;
  email?: string;
  role: "admin" | "member";
  disabled: boolean;
  emailVerified?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type RegistrationSettings = {
  enabled: boolean;
  requireInvite: boolean;
};

export type RegistrationInvite = {
  id: string;
  codePrefix: string;
  note: string;
  maxUses: number;
  usedCount: number;
  disabled: boolean;
  expiresAt?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
};

export type ResourceGrant = {
  id: string;
  resourceType: "device" | "project" | "session";
  resourceId: string;
  userId: string;
  username?: string;
  userEmail?: string;
  role: "viewer" | "operator";
  createdBy?: string;
  createdAt: string;
};

export type ResourceAccessRole = "owner" | "operator" | "viewer";

export type ProjectResource = {
  id: string;
  deviceId: string;
  ownerUserId: string;
  directory: string;
  backendKind?: BackendKind;
  opencodeProjectId?: string;
  title?: string;
  vcs?: string;
  accessRole?: ResourceAccessRole;
  createdAt: string;
  updatedAt: string;
  lastSessionAt?: string;
};

export type SessionResource = {
  id: string;
  deviceId: string;
  projectId?: string;
  opencodeProjectId?: string;
  ownerUserId: string;
  directory?: string;
  title?: string;
  accessRole?: ResourceAccessRole;
  lastActivityTime?: number;
  updatedAt?: string;
  seenAt: string;
  parentID?: string;
  parentId?: string;
  parent_id?: string;
  parentState?: "root" | "child" | "unknown";
  preferenceState?: "normal" | "starred" | "archived";
};

export type MessageBundle = {
  info: {
    id: string;
    parentID?: string;
    role?: string;
    time?: number;
    createdTime?: number;
    completedTime?: number;
    // Pi 助手消息的生成用量与实测速度（tok/s），其他后端不提供。
    outputTokens?: number;
    outputTokensPerSecond?: number;
  };
  parts: Array<Record<string, unknown>>;
};

export const messageBlobType = "code-mirror-message-blob-v1" as const;
export const MESSAGE_BLOB_CHUNK_BYTES = 256 * 1024;
export type MessageBlobDescriptor = {
  type: typeof messageBlobType;
  blobID: string;
  size: number;
  field: "diff" | "patch" | "patchText";
  preview?: string;
};
export type MessageBlobChunk = {
  blobID: string;
  field: MessageBlobDescriptor["field"];
  offset: number;
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
  encoding: "base64";
  dataBase64: string;
};
export type FetchedMessageBlobChunk = Omit<MessageBlobChunk, "dataBase64"> & {
  bytes: Uint8Array;
};

export function decodeMessageBlobBase64(value: string) {
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("message blob response contains invalid base64");
  }
}

export function isMessageBlobDescriptor(
  value: unknown,
): value is MessageBlobDescriptor {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === messageBlobType &&
    typeof v.blobID === "string" &&
    /^[0-9a-f]{64}$/.test(v.blobID) &&
    typeof v.size === "number" &&
    Number.isFinite(v.size) &&
    Number.isSafeInteger(v.size) &&
    v.size >= 0 &&
    (v.field === "diff" || v.field === "patch" || v.field === "patchText") &&
    (v.preview === undefined || typeof v.preview === "string")
  );
}

export function decodeMessageBlobUtf8(data: Uint8Array, eof: boolean) {
  let length = data.length;
  if (!eof) {
    for (let trim = 0; trim <= 3 && length - trim >= 0; trim++) {
      try {
        return {
          text: new TextDecoder("utf-8", { fatal: true }).decode(
            data.slice(0, length - trim),
          ),
          nextOffset: length - trim,
        };
      } catch {
        /* try a shorter boundary */
      }
    }
    throw new Error("message blob chunk has an invalid UTF-8 boundary");
  }
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(data),
      nextOffset: length,
    };
  } catch {
    throw new Error("message blob chunk is not valid UTF-8");
  }
}

export async function fetchMessageBlobChunk(
  deviceId: string,
  payload: {
    projectPath: string;
    sessionId: string;
    messageId: string;
    partId: string;
    descriptor: MessageBlobDescriptor;
    offset: number;
  },
  options: RequestSignalOptions = {},
): Promise<FetchedMessageBlobChunk> {
  if (
    !Number.isSafeInteger(payload.offset) ||
    payload.offset < 0 ||
    payload.offset > payload.descriptor.size
  )
    throw new Error("invalid message blob offset");
  const query = new URLSearchParams({
    offset: String(payload.offset),
    limit: String(MESSAGE_BLOB_CHUNK_BYTES),
  });
  const response = await opencode<unknown>(
    deviceId,
    {
      method: "GET",
      projectPath: payload.projectPath,
      query: query.toString(),
      path: `/session/${encodeURIComponent(payload.sessionId)}/message/${encodeURIComponent(payload.messageId)}/part/${encodeURIComponent(payload.partId)}/blob/${encodeURIComponent(payload.descriptor.blobID)}`,
    },
    options,
  );
  if (!response || typeof response !== "object")
    throw new Error("malformed message blob response");
  const v = response as Record<string, unknown>;
  const integer = (x: unknown) =>
    typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  if (
    v.blobID !== payload.descriptor.blobID ||
    !["diff", "patch", "patchText"].includes(String(v.field))
  )
    throw new Error("message blob response identity mismatch");
  if (
    v.encoding !== "base64" ||
    !integer(v.offset) ||
    !integer(v.nextOffset) ||
    !integer(v.totalBytes) ||
    typeof v.eof !== "boolean" ||
    typeof v.dataBase64 !== "string"
  )
    throw new Error("malformed message blob response fields");
  const offset = v.offset as number;
  const nextOffset = v.nextOffset as number;
  const totalBytes = v.totalBytes as number;
  if (
    offset !== payload.offset ||
    totalBytes !== payload.descriptor.size ||
    nextOffset < offset ||
    nextOffset > totalBytes ||
    v.eof !== (nextOffset === totalBytes)
  )
    throw new Error("invalid message blob response range");
  const bytes = decodeMessageBlobBase64(v.dataBase64);
  if (bytes.length !== nextOffset - offset)
    throw new Error("message blob response byte length mismatch");
  if (!v.eof && nextOffset === offset)
    throw new Error("message blob response made no progress");
  const { dataBase64: _dataBase64, ...wire } = v as MessageBlobChunk;
  return { ...wire, bytes };
}

export const unauthorizedEventName = "code-mirror:unauthorized";
const opencodeGzipJSONContentType = "application/x-code-mirror-gzip-json";

export class OpencodeError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "OpencodeError";
    this.status = status;
  }
}

export class RequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

export class IncompleteCatalogError extends Error {
  constructor(message = "session catalog is truncated without a cursor") {
    super(message);
    this.name = "IncompleteCatalogError";
  }
}

// A definitive resource resolution failure. The server reports both genuinely
// missing resources and resources the user may not access as 404; a 403 is
// treated as equally definitive. Network failures, aborts, and agent-side
// errors are NOT definitive and must not trigger destructive local cleanup.
export function isNotFoundOrForbiddenError(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    (error.status === 404 || error.status === 403)
  );
}

export function isIncompleteCatalog(catalog: {
  truncated: boolean;
  nextCursor?: string;
}): boolean {
  return catalog.truncated === true && !catalog.nextCursor;
}

type OpencodeEnvelope<T> = {
  ok: boolean;
  status: number;
  body: T;
  headers?: Record<string, string>;
  error?: string;
};
export type OpencodeResult<T> = {
  body: T;
  headers: Record<string, string>;
  status: number;
};

type RequestOptions = RequestInit & {
  suppressUnauthorizedEvent?: boolean;
};

export type RequestSignalOptions = {
  signal?: AbortSignal;
  throwOnError?: boolean;
};

export class AbortError extends Error {
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

function withAbortError<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((err: unknown) => {
    if (isAbortError(err))
      throw new AbortError(err instanceof Error ? err.message : "aborted");
    throw err;
  });
}

export async function login(username: string, password: string) {
  return request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export async function registrationConfig() {
  return request<RegistrationSettings>("/api/auth/registration-config");
}

export async function startRegistration(
  username: string,
  email: string,
  password: string,
  turnstileToken: string,
  inviteCode?: string,
) {
  return request<{ ok: boolean }>("/api/auth/register/start", {
    method: "POST",
    body: JSON.stringify({
      username,
      email,
      password,
      turnstileToken,
      inviteCode,
    }),
  });
}

export async function verifyRegistration(email: string, code: string) {
  return request<{ ok: boolean; user: CurrentUser }>(
    "/api/auth/register/verify",
    {
      method: "POST",
      body: JSON.stringify({ email, code }),
    },
  );
}

export async function me(
  options: { suppressUnauthorizedEvent?: boolean } = {},
) {
  return request<CurrentUser>("/api/me", {
    suppressUnauthorizedEvent: options.suppressUnauthorizedEvent,
  });
}

export async function changePassword(
  currentPassword: string,
  newPassword: string,
) {
  const result = await request<{ ok: boolean }>("/api/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  closeAllDirectTransports();
  return result;
}

export async function logout() {
  const result = await request<{ ok: boolean }>("/api/auth/logout", {
    method: "POST",
  });
  closeAllDirectTransports();
  return result;
}

export function listNotifications(options: RequestSignalOptions = {}) {
  return request<{ notifications: CloudNotification[]; unreadCount: number; revision: number }>("/api/notifications", { signal: options.signal });
}

export function createNotification(payload: CreateCloudNotification) {
  return request<{ created: boolean; notification: CloudNotification; revision: number }>("/api/notifications", { method: "POST", body: JSON.stringify(payload) });
}

export function markNotificationsRead(throughRevision: number) {
  return request<{ revision: number; changed: boolean }>("/api/notifications/read", { method: "POST", body: JSON.stringify({ throughRevision }) });
}

export function deleteNotification(id: string) {
  return request<{ revision: number }>(`/api/notifications/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function clearNotifications(throughRevision: number) {
  return request<{ revision: number; changed: boolean }>(`/api/notifications?${new URLSearchParams({ throughRevision: String(throughRevision) })}`, { method: "DELETE" });
}

export function notificationEventsURL() {
  return "/api/notifications/events";
}

export function interactionEventsURL() {
  return "/api/interactions/events";
}

export type PushConfig = {
  enabled: boolean;
  applicationServerKey?: string;
};

export type PushSubscriptionKeys = {
  p256dh: string;
  auth: string;
};

export type PushSubscriptionInput = {
  endpoint: string;
  expirationTime: number | null;
  keys: PushSubscriptionKeys;
};

export function getPushConfig(options: RequestSignalOptions = {}) {
  return request<PushConfig>("/api/push/config", { signal: options.signal });
}

export function upsertPushSubscription(payload: PushSubscriptionInput) {
  return request<{ ok: true }>("/api/push/subscriptions", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function deletePushSubscription(endpoint: string) {
  return request<{ deleted: boolean }>("/api/push/subscriptions", {
    method: "DELETE",
    body: JSON.stringify({ endpoint }),
  });
}

export function reportPushActivity(endpoint: string, options: RequestSignalOptions = {}) {
  return request<{ ok: true }>("/api/push/subscriptions/activity", {
    method: "POST",
    body: JSON.stringify({ endpoint }),
    signal: options.signal,
  });
}

export type ServerChanConfig = {
  configured: boolean;
  enabled: boolean;
  sendkeyHint?: string;
};

export function getServerChanConfig(options: RequestSignalOptions = {}) {
  return request<ServerChanConfig>("/api/notifications/serverchan", { signal: options.signal });
}

export function updateServerChanConfig(payload: { sendkey?: string; enabled?: boolean }) {
  return request<ServerChanConfig>("/api/notifications/serverchan", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function deleteServerChanConfig() {
  return request<ServerChanConfig>("/api/notifications/serverchan", { method: "DELETE" });
}

export function sendServerChanTestPush() {
  return request<{ ok: true }>("/api/notifications/serverchan/test", { method: "POST" });
}

export async function listAdminUsers() {
  return request<{ users: AdminUser[] }>("/api/admin/users");
}

export async function createAdminUser(
  username: string,
  password: string,
  role: AdminUser["role"],
  email?: string,
) {
  return request<AdminUser>("/api/admin/users", {
    method: "POST",
    body: JSON.stringify({ username, email, password, role }),
  });
}

export async function updateAdminUser(
  userId: string,
  payload: { username?: string; email?: string; role?: AdminUser["role"] },
) {
  return request<AdminUser>(`/api/admin/users/${userId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function resetAdminUserPassword(userId: string, password: string) {
  return request<{ ok: boolean }>(`/api/admin/users/${userId}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export async function disableAdminUser(userId: string) {
  return request<AdminUser>(`/api/admin/users/${userId}/disable`, {
    method: "POST",
  });
}

export async function enableAdminUser(userId: string) {
  return request<AdminUser>(`/api/admin/users/${userId}/enable`, {
    method: "POST",
  });
}

export async function getAdminRegistrationSettings() {
  return request<RegistrationSettings>("/api/admin/registration/settings");
}

export async function updateAdminRegistrationSettings(
  payload: Partial<RegistrationSettings>,
) {
  return request<RegistrationSettings>("/api/admin/registration/settings", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

// DirectSettings 描述后台管理的 STUN 服务器列表。列表为空表示关闭直连。
export type DirectSettings = {
  stunUrls: string[];
  defaultStunUrls: string[];
  maxStunUrls: number;
};

export async function getAdminDirectSettings() {
  return request<DirectSettings>("/api/admin/direct/settings");
}

export async function updateAdminDirectSettings(stunUrls: string[]) {
  return request<DirectSettings>("/api/admin/direct/settings", {
    method: "PATCH",
    body: JSON.stringify({ stunUrls }),
  });
}

export async function listAdminInvites() {
  return request<{ invites: RegistrationInvite[] }>("/api/admin/invites");
}

export async function createAdminInvite(payload: {
  note?: string;
  maxUses?: number;
  expiresAt?: string;
}) {
  return request<{ invite: RegistrationInvite; code: string }>(
    "/api/admin/invites",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function disableAdminInvite(inviteId: string) {
  return request<RegistrationInvite>(`/api/admin/invites/${inviteId}/disable`, {
    method: "POST",
  });
}

export async function enableAdminInvite(inviteId: string) {
  return request<RegistrationInvite>(`/api/admin/invites/${inviteId}/enable`, {
    method: "POST",
  });
}

export async function deleteAdminInvite(inviteId: string) {
  return request<{ ok: boolean }>(`/api/admin/invites/${inviteId}`, {
    method: "DELETE",
  });
}

export async function listShares(
  resourceType: ResourceGrant["resourceType"],
  resourceId: string,
) {
  const query = new URLSearchParams({ resourceType, resourceId }).toString();
  return request<{ shares: ResourceGrant[] }>(`/api/shares?${query}`);
}

export async function createShare(payload: {
  resourceType: ResourceGrant["resourceType"];
  resourceId: string;
  userId?: string;
  user?: string;
  role: ResourceGrant["role"];
}) {
  return request<ResourceGrant>("/api/shares", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function deleteShare(shareId: string) {
  return request<{ ok: boolean }>(`/api/shares/${shareId}`, {
    method: "DELETE",
  });
}

export async function updateShareRole(
  shareId: string,
  role: ResourceGrant["role"],
) {
  return request<ResourceGrant>(`/api/shares/${shareId}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  });
}

export async function listResourceProjects(options: RequestSignalOptions = {}) {
  return request<{ projects: ProjectResource[] }>("/api/resources/projects", {
    signal: options.signal,
  });
}

// fetchCurrentProject calls OpenCode GET /project/current with the supplied
// ProjectPath. OpenCode resolves the directory against its known workspaces
// and returns the single canonical project object whose id and worktree
// Cloud persists as a durable resource before reporting success. The Agent
// remains the directory authorization boundary. The parser only accepts a
// response that conforms to the actual OpenCode Project schema: a non-empty
// string id and a non-empty string worktree. Anything else (missing id,
// directory-only, array body, non-object body) is a malformed response and is
// surfaced as an error so the Web does not synthesize a canonical value the
// server never returned.
export async function fetchCurrentProject(
  deviceId: string,
  directory: string,
  options: RequestSignalOptions = {},
): Promise<OpencodeProject> {
  const body = await opencode<unknown>(
    deviceId,
    { method: "GET", path: "/project/current", projectPath: directory },
    options,
  );
  const project = normalizeCurrentProject(body);
  if (!project) {
    throw new Error(
      "OpenCode /project/current response is missing a required id or canonical worktree",
    );
  }
  return project;
}

function normalizeCurrentProject(value: unknown): OpencodeProject | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  if (typeof raw.worktree !== "string" || !raw.worktree.trim()) return null;
  return { ...raw, id: raw.id.trim(), worktree: raw.worktree.trim() } as OpencodeProject;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// OpenCode-only: this endpoint lists OpenCode sessions and must not be
// overloaded with Pi catalog semantics. Pi sessions are served exclusively by
// the typed /api/devices/{id}/coding-agent operation union (see ADR-0052).
export async function listResourceSessions(options: RequestSignalOptions = {}) {
  return request<{ sessions: SessionResource[] }>("/api/resources/sessions", { signal: options.signal });
}

export async function resolveProject(
  projectId: string,
  options: RequestSignalOptions = {},
) {
  return request<ProjectResource>(
    `/api/resources/projects/${encodeURIComponent(projectId)}`,
    { signal: options.signal },
  );
}

export async function resolveSession(
  sessionId: string,
  options: RequestSignalOptions = {},
) {
  return request<SessionResource>(
    `/api/resources/sessions/${encodeURIComponent(sessionId)}`,
    { signal: options.signal },
  );
}

export type DeleteSessionResponse = {
  ok: true;
  deletedSessionIds: string[];
};

export async function deleteSessionResource(
  sessionId: string,
  options: RequestSignalOptions = {},
) {
  return request<DeleteSessionResponse>(
    `/api/resources/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE", signal: options.signal },
  );
}

export type DeleteProjectResponse = {
  ok: true;
  projectId: string;
  deletedSessionIds: string[];
};

export async function deleteProjectResource(
  projectId: string,
  options: RequestSignalOptions = {},
) {
  return request<DeleteProjectResponse>(
    `/api/resources/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE", signal: options.signal },
  );
}

export async function listMyShares() {
  return request<{ projects: ProjectResource[]; sessions: SessionResource[] }>(
    "/api/shares/mine",
  );
}

export async function listDevices() {
  return request<{ devices: Device[] }>("/api/devices");
}

export async function listProjectSessionCatalog(
  projectId: string,
  deviceId: string,
  section: "active" | "archived",
  cursor?: string,
  options: RequestSignalOptions = {},
) {
  const query = new URLSearchParams({ deviceId, section, limit: "30" });
  if (cursor) query.set("cursor", cursor);
  const catalog = await request<ProjectSessionCatalog>(
    `/api/resources/projects/${encodeURIComponent(projectId)}/sessions?${query.toString()}`,
    { signal: options.signal },
  );
  if (isIncompleteCatalog(catalog)) {
    throw new IncompleteCatalogError(
      "session catalog is truncated and cannot be paged further",
    );
  }
  return catalog;
}

export async function updateSessionPreference(
  sessionId: string,
  deviceId: string,
  state: SessionPreference,
  options: RequestSignalOptions = {},
) {
  return request<{
    preference: { state: SessionPreference } | null;
    revision: string | number;
  }>(`/api/resources/sessions/${encodeURIComponent(sessionId)}/preference`, {
    method: "PUT",
    body: JSON.stringify({ deviceId, state }),
    signal: options.signal,
  });
}

export async function registerDevice(name: string, backendKind: BackendKind = "opencode") {
  return request<{ device: Device; token: string }>("/api/devices", {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify({ name, backendKind }),
  });
}

export async function rotateDeviceCredentials(deviceId: string) {
  const result = await request<{ device: Device; token: string }>(
    `/api/devices/${encodeURIComponent(deviceId)}/credentials/rotate`,
    {
      method: "POST",
      cache: "no-store",
    },
  );
  closeDirectTransport(deviceId);
  return result;
}

export async function deleteDevice(deviceId: string) {
  const result = await request<{ ok: true }>(`/api/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
  });
  closeDirectTransport(deviceId);
  return result;
}

export async function opencode<T>(
  deviceId: string,
  payload: {
    method: string;
    path: string;
    query?: string;
    projectPath?: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
  options: RequestSignalOptions = {},
): Promise<T> {
  return (await opencodeWithMeta<T>(deviceId, payload, options)).body;
}

export async function opencodeWithMeta<T>(
  deviceId: string,
  payload: {
    method: string;
    path: string;
    query?: string;
    projectPath?: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
  options: RequestSignalOptions = {},
): Promise<OpencodeResult<T>> {
  // 直连只服务 Cloud 不需要自己处理或观察的请求；租约等级决定写入能不能走
  // 直连，重放规则决定失败后能不能回退中继（ADR-0094）。
  if (isEligibleDirectRequest("opencode", payload, directTransportLevel(deviceId))) {
    try {
      const direct = await tryDirectOpencode(deviceId, payload, options.signal);
      if (direct) {
        // Agent 回退标记表示它没能服务这条请求，可以安全地在中继上重放。
        if (!direct.ok && hasDirectFallbackHeader(direct.headers)) throw new DirectTransportUnavailableError("direct request rejected");
        if (!direct.ok) throw new OpencodeError(direct.error || `opencode returned ${direct.status}`, direct.status || 500);
        return { body: await decodeCompressedValues(direct.body as T), headers: normalizeEnvelopeHeaders(direct.headers), status: direct.status || 200 };
      }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) throw new AbortError();
      if (error instanceof OpencodeError) throw error;
      if (!directReplayAllowed(payload.method === "GET", error)) throw error;
    }
  }
  if (options.signal?.aborted) throw new AbortError();
  const response = await withAbortError(
    fetch(`/api/devices/${deviceId}/opencode`, {
      method: "POST",
      credentials: "include",
      headers: {
        Accept: opencodeGzipJSONContentType,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        method: payload.method,
        path: payload.path,
        query: payload.query,
        projectPath: payload.projectPath,
        body: payload.body === undefined ? undefined : payload.body,
        headers: payload.headers,
      }),
      signal: options.signal,
    }),
  );

  const envelope = await readOpencodeEnvelope<T>(response);

  if (!response.ok) {
    if (response.status === 401)
      window.dispatchEvent(new CustomEvent(unauthorizedEventName));
    throw new Error(
      opencodeEnvelopeError(envelope) || `request failed: ${response.status}`,
    );
  }

  if (!envelope.ok) {
    throw new OpencodeError(
      envelope.error || `opencode returned ${envelope.status}`,
      envelope.status,
    );
  }
  return {
    body: await decodeCompressedValues(envelope.body),
    headers: normalizeEnvelopeHeaders(envelope.headers),
    status: envelope.status,
  };
}

function normalizeEnvelopeHeaders(headers: Record<string, string> | undefined) {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers).filter(([, value]) => typeof value === "string"),
  );
}

function hasDirectFallbackHeader(headers: Record<string, string> | undefined) {
  return Object.entries(headers ?? {}).some(([name, value]) => name.toLowerCase() === "x-code-mirror-direct-fallback" && value.toLowerCase() === "true");
}

// directReplayAllowed 判断一次失败的直连尝试能否在设备中继上重放。
//
// 读请求是幂等的，可以重放。写入只在“直连数据面没有执行它”时才能重放：一旦
// Agent 可能已经执行过它，重放会重复副作用（ADR-0029、ADR-0094）。Agent 的回退
// 标记就表示“未执行”，而超时或通道中断属于结果未知。
function directReplayAllowed(isRead: boolean, error: unknown): boolean {
  if (isRead) return error instanceof DirectTransportUnavailableError || error instanceof TypeError;
  return error instanceof DirectTransportUnavailableError && !error.attempted;
}

async function readOpencodeEnvelope<T>(
  response: Response,
): Promise<OpencodeEnvelope<T>> {
  const contentType = response.headers.get("Content-Type") || "";
  if (contentType.includes(opencodeGzipJSONContentType)) {
    const text = await decodeGzipBuffer(await response.arrayBuffer());
    return JSON.parse(text) as OpencodeEnvelope<T>;
  }
  return response.json().catch(() => ({
    ok: false,
    status: response.status,
    body: undefined as T,
  })) as Promise<OpencodeEnvelope<T>>;
}

async function decodeGzipBuffer(data: ArrayBuffer) {
  if (typeof DecompressionStream === "undefined")
    return new TextDecoder().decode(data);
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(buffer);
}

function opencodeEnvelopeError(envelope: OpencodeEnvelope<unknown>) {
  const error = envelope.error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string") return message;
  }
  return "";
}

export async function uploadAttachments(
  deviceId: string,
  payload: { sessionId: string; projectPath?: string; files: File[] },
) {
  const form = new FormData();
  form.set("sessionId", payload.sessionId);
  if (payload.projectPath) form.set("projectPath", payload.projectPath);
  for (const file of payload.files) form.append("files", file, file.name);

  const response = await fetch(`/api/devices/${deviceId}/attachments`, {
    method: "POST",
    credentials: "include",
    body: form,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401)
      window.dispatchEvent(new CustomEvent(unauthorizedEventName));
    throw new Error(
      data?.error?.message || `request failed: ${response.status}`,
    );
  }
  if (!data?.ok)
    throw new Error(
      data?.error || `attachment upload returned ${data?.status || "error"}`,
    );
  return data.body as { attachments: FilePartInput[] };
}

export function attachmentPreviewURL(
  deviceId: string,
  sessionId: string,
  url: string,
) {
  const query = new URLSearchParams({ sessionId, url });
  return `/api/devices/${deviceId}/attachments/preview?${query.toString()}`;
}

export function attachmentTokenPreviewURL(
  deviceId: string,
  sessionId: string,
  token: string,
) {
  const query = new URLSearchParams({ sessionId, token });
  return `/api/devices/${deviceId}/attachments/preview?${query.toString()}`;
}

export function attachmentDownloadURL(
  deviceId: string,
  sessionId: string,
  token: string,
) {
  const query = new URLSearchParams({ sessionId, token });
  return `/api/devices/${deviceId}/attachments/download?${query.toString()}`;
}

export const codeMirrorAttachmentType = "code-mirror-attachment-v1";

export type CodeMirrorAttachmentEnvelope = {
  type: typeof codeMirrorAttachmentType;
  token: string;
  filename: string;
  mime: string;
  size: number;
};

export function isCodeMirrorAttachmentEnvelope(
  value: unknown,
): value is CodeMirrorAttachmentEnvelope {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.type === codeMirrorAttachmentType &&
    typeof obj.token === "string" &&
    typeof obj.filename === "string" &&
    typeof obj.mime === "string"
  );
}

const imageMIMER = /^image\/(png|jpeg|webp|gif)$/i;

export function isAttachmentImage(mime: string) {
  return imageMIMER.test(mime);
}

export function opencodeEventsURL(deviceId: string, projectPath = "") {
  const query = new URLSearchParams();
  if (projectPath) query.set("projectPath", projectPath);
  const queryString = query.toString();
  return `/api/devices/${deviceId}/opencode/events${queryString ? `?${queryString}` : ""}`;
}

export function opencodeEventsWSURL(deviceId: string, projectPath = "") {
  const query = new URLSearchParams();
  if (projectPath) query.set("projectPath", projectPath);
  const queryString = query.toString();
  const path = `/api/devices/${deviceId}/opencode/events/ws${queryString ? `?${queryString}` : ""}`;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${path}`;
}

export function opencodeControlEventsWSURL(deviceId: string) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/devices/${deviceId}/control/events/ws`;
}

type FrontendLogLevel = "debug" | "info" | "warn" | "error";
type FrontendLogEntry = {
  level: FrontendLogLevel;
  message: string;
  extra?: Record<string, unknown>;
  createdAt: number;
};

const frontendLogQueue: FrontendLogEntry[] = [];
let frontendLogFlushTimer: ReturnType<typeof setTimeout> | undefined;
let frontendLogFlushInFlight = false;
let frontendLogFlushPending = false;
const frontendLogMaxBatch = 200;
const frontendLogNormalDelay = 10_000;
const frontendLogPriorityDelay = 2_000;

export async function logFrontend(
  level: FrontendLogLevel,
  message: string,
  extra?: Record<string, unknown>,
) {
  if (import.meta.env.MODE === "test") {
    return request<{ ok: boolean }>("/api/log/frontend", {
      method: "POST",
      body: JSON.stringify({ level, message, extra }),
    }).catch(() => undefined);
  }
  frontendLogQueue.push({ level, message, extra, createdAt: Date.now() });
  scheduleFrontendLogFlush(
    level === "error" || level === "warn"
      ? frontendLogPriorityDelay
      : frontendLogNormalDelay,
  );
  if (frontendLogQueue.length >= frontendLogMaxBatch) void flushFrontendLogs();
}

function scheduleFrontendLogFlush(delay: number) {
  if (frontendLogFlushTimer) return;
  frontendLogFlushTimer = setTimeout(() => {
    frontendLogFlushTimer = undefined;
    void flushFrontendLogs();
  }, delay);
}

async function flushFrontendLogs() {
  if (frontendLogFlushInFlight) {
    frontendLogFlushPending = true;
    return;
  }
  if (frontendLogFlushTimer) {
    clearTimeout(frontendLogFlushTimer);
    frontendLogFlushTimer = undefined;
  }
  const entries = frontendLogQueue.splice(0, frontendLogMaxBatch);
  if (entries.length === 0) return;
  frontendLogFlushInFlight = true;
  try {
    await request<{ ok: boolean }>("/api/log/frontend", {
      method: "POST",
      body: JSON.stringify({
        level: highestLogLevel(entries),
        message: "frontend logs batch",
        extra: {
          entries,
          count: entries.length,
          remaining: frontendLogQueue.length,
        },
      }),
    });
  } catch {
    frontendLogQueue.unshift(...entries);
  } finally {
    frontendLogFlushInFlight = false;
  }
  if (
    frontendLogFlushPending ||
    frontendLogQueue.length >= frontendLogMaxBatch
  ) {
    frontendLogFlushPending = false;
    void flushFrontendLogs();
  } else if (frontendLogQueue.length > 0) {
    scheduleFrontendLogFlush(frontendLogNormalDelay);
  }
}

function highestLogLevel(entries: FrontendLogEntry[]): FrontendLogLevel {
  if (entries.some((entry) => entry.level === "error")) return "error";
  if (entries.some((entry) => entry.level === "warn")) return "warn";
  if (entries.some((entry) => entry.level === "info")) return "info";
  return "debug";
}

async function request<T = unknown>(
  path: string,
  init: RequestOptions = {},
): Promise<T> {
  const { suppressUnauthorizedEvent, ...fetchInit } = init;
  const response = await withAbortError(
    fetch(path, {
      ...fetchInit,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...fetchInit.headers,
      },
    }),
  );

  const data = await response.json().catch((error: unknown) => {
    if (isAbortError(error)) throw error;
    return {};
  });
  if (!response.ok) {
    if (response.status === 401 && !suppressUnauthorizedEvent) {
      window.dispatchEvent(new CustomEvent(unauthorizedEventName));
    }
    const message =
      data?.error?.message || `request failed: ${response.status}`;
    throw new RequestError(message, response.status, data?.error?.code);
  }
  return data as T;
}

export type PiProject = {
  id: string;
  deviceId: string;
  title: string;
  accessRole: ResourceAccessRole;
  updatedAt?: string;
  // directory 是项目工作目录（cwd）。浏览器用它给直连请求路由（ADR-0097）。
  directory?: string;
};

export type PiSession = {
  id: string;
  deviceId: string;
  projectId: string;
  accessRole: ResourceAccessRole;
  title?: string;
  messageCount: number;
  // Pi 端会话文件大小，旧 Agent/sidecar 不返回。
  sizeBytes?: number;
  createdAt?: string;
  modifiedAt?: string;
  persisted: boolean;
  active: boolean;
  // nativeId/directory 是直连路由信息：会话的原生 id 和真实工作目录（cwd），
  // 与 Cloud 响应里的字段同名（ADR-0097）。深链接还没拿到它们之前，同一条
  // 操作会走中继。
  nativeId?: string;
  directory?: string;
};

export function piProjectWorkspaceKey(projectId: string): string {
  return `pi-project:${projectId}`;
}

export function isPiProjectWorkspaceKey(value: string): boolean {
  return value.startsWith("pi-project:");
}

export function piProjectIdFromWorkspaceKey(value: string): string {
  return isPiProjectWorkspaceKey(value) ? value.slice("pi-project:".length) : "";
}

export type PiCodingAgentOperation =
  | 'project.list'
  | 'session.list'
  | 'session.create'
  | 'session.get'
  | 'session.close'
  | 'session.name.regenerate'
  | 'chat.history'
  | 'chat.prompt'
  | 'chat.cancel'
  | 'model.list'
  | 'model.set'
  | 'approval.list'
  | 'approval.respond'
  | 'approval.clear'
  | 'approval.history';

export type PiToolCall = {
  id: string;
  name: 'read' | 'grep' | 'find' | 'ls' | 'write' | 'edit' | 'bash';
  input: Record<string, unknown>;
  status: 'running' | 'completed' | 'error';
  output?: string;
};
export type PiChatMessageError = { reason: 'error' | 'length'; message?: string };
export type PiChatMessage = { id: string; role: 'user' | 'assistant'; text?: string; tools?: PiToolCall[]; createdAt: string; outputTokens?: number; outputTokensPerSecond?: number; error?: PiChatMessageError };
export type PiChatCursor = { epoch: string; sequence: number };
// Pi 会话的上下文用量估算。tokens 为 null 表示暂不可知（例如刚压缩后）。
export type PiContextUsage = { tokens: number | null; contextWindow: number };
export type PiChatHistory = {
  messages: PiChatMessage[];
  cursor: PiChatCursor;
  status: 'busy' | 'idle';
  contextUsage?: PiContextUsage | null;
  // 增量读取元数据。旧版 bridge 不返回这些字段，Web 因此回退到整窗替换。
  anchorFound?: boolean;
  truncated?: boolean;
  eventId?: number;
};
export type PiApproval = {
  id: string;
  sessionId: string;
  tool: 'read' | 'write' | 'edit' | 'bash';
  path?: string;
  command?: string;
  reviewerFeedback?: string;
  createdAt: string;
  expiresAt?: string;
};
export type PiApprovalCursor = PiChatCursor;
export type PiApprovalList = { approvals: PiApproval[]; cursor: PiApprovalCursor };
export type PiApprovalDecision = 'once' | 'session' | 'reject';
export type PiApprovalHistoryItem = {
  id: string;
  sessionId: string;
  tool: 'read' | 'write' | 'edit' | 'bash';
  path?: string;
  command?: string;
  decision?: PiApprovalDecision;
  decisionSource?: 'user' | 'session_rule' | 'llm' | 'policy';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'timed_out' | 'rejected' | 'expired';
  error?: string;
  requestedAt: string;
  decidedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  providerId?: string;
  modelId?: string;
  policy?: string;
  reason?: string;
  reviewerOutcome?: 'allow' | 'reject' | 'escalate' | 'error';
  reviewerDurationMs?: number;
};
export type PiApprovalHistory = { items: PiApprovalHistoryItem[]; offset: number; total: number };
export type PiApprovalEvent = PiApprovalCursor & {
  type: 'approval.replaced' | 'approval.resync';
  sessionId: string;
  approvals: PiApproval[];
};
export type PiModel = {
  providerId: string;
  providerName?: string;
  modelId: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
};
export type PiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type PiModelSelection = { providerId: string; modelId: string; thinkingLevel?: PiThinkingLevel };
export type PiModelCatalog = { models: PiModel[]; current: PiModelSelection | null };

// Discriminated request union: each operation accepts only its legal public
// fields. The public request never carries cwd/nativeId — those are resolved
// authoritatively on the Cloud side from the canonical session ID.
export type PiCodingAgentRequest =
  | { operation: 'project.list' }
  | { operation: 'session.list'; projectId: string }
  | { operation: 'session.create'; projectId: string; title?: string }
  | { operation: 'session.get'; sessionId: string }
  | { operation: 'session.close'; sessionId: string }
  | { operation: 'session.name.regenerate'; sessionId: string }
  | { operation: 'chat.history'; sessionId: string; afterMessageId?: string }
  | { operation: 'chat.prompt'; sessionId: string; prompt: string }
  | { operation: 'chat.cancel'; sessionId: string }
  | { operation: 'model.list'; sessionId: string }
  | { operation: 'model.set'; sessionId: string; providerId: string; modelId: string; thinkingLevel: PiThinkingLevel }
  | { operation: 'approval.list'; sessionId: string }
  | { operation: 'approval.respond'; sessionId: string; approvalId: string; decision: PiApprovalDecision }
  | { operation: 'approval.clear'; sessionId: string }
  | { operation: 'approval.history'; sessionId: string; offset: number; limit: number };

async function piCodingAgentSend<T>(
  deviceId: string,
  request: PiCodingAgentRequest,
  options: RequestSignalOptions = {},
): Promise<T> {
  // 会话级 Pi 操作优先走直连：浏览器用会话的原生路由信息自己构造 Agent 命令，
  // Cloud 需要观察的操作和缺少路由信息的会话继续走中继（ADR-0097）。
  if ("sessionId" in request) {
    const store = useWebStore.getState();
    const routing = store.piRoutingBySessionKey[`${deviceId}:${request.sessionId}`];
    const direct = routing ? piDirectAgentCommand(request, directTransportLevel(deviceId), routing) : null;
    if (direct) {
      try {
        const response = await tryDirectPi(deviceId, direct.payload, options.signal);
        if (response) {
          if (!response.ok && hasDirectFallbackHeader(response.headers)) throw new DirectTransportUnavailableError("direct request rejected");
          if (!response.ok) throw new RequestError(response.error || `coding-agent returned ${response.status}`, response.status || 500, typeof response.error === "string" ? response.error : undefined);
          // 中继会把响应里的原生会话 id 改写成公开 id（approval.list/history），
          // 直连响应要在这里做同样的翻译，浏览器解析器才能通过校验。
          return translateDirectPiBody(response.body, routing.nativeId, request.sessionId) as T;
        }
      } catch (error) {
        if (isAbortError(error) || options.signal?.aborted) throw new AbortError();
        if (error instanceof RequestError) throw error;
        if (!directReplayAllowed(direct.isRead, error)) throw error;
      }
    }
  }
  const response = await withAbortError(
    fetch(`/api/devices/${deviceId}/coding-agent`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: options.signal,
    }),
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401)
      window.dispatchEvent(new CustomEvent(unauthorizedEventName));
    throw new RequestError(
      data?.error?.message || `coding-agent failed: ${response.status}`,
      response.status,
      data?.error?.code,
    );
  }
  if (data && data.error) {
    throw new RequestError(data.error.message || 'coding-agent error', response.status, data.error.code);
  }
  return data as T;
}

export async function listPiProjects(
  deviceId: string,
  options: RequestSignalOptions = {},
): Promise<PiProject[]> {
  const data = await piCodingAgentSend<{ projects: PiProject[] }>(
    deviceId,
    { operation: 'project.list' },
    options,
  );
  return data.projects ?? [];
}

export async function listPiSessions(
  deviceId: string,
  projectId: string,
  options: RequestSignalOptions = {},
): Promise<PiSession[]> {
  const data = await piCodingAgentSend<{ sessions: PiSession[] }>(
    deviceId,
    { operation: 'session.list', projectId },
    options,
  );
  const sessions = data.sessions ?? [];
  // 目录同步响应同时更新直连路由表（ADR-0097）。
  useWebStore.getState().rememberPiRouting(deviceId, sessions);
  return sessions;
}

export async function createPiSession(
  deviceId: string,
  projectId: string,
  title?: string,
  options: RequestSignalOptions = {},
): Promise<PiSession> {
  const data = await piCodingAgentSend<{ session: PiSession }>(
    deviceId,
    { operation: 'session.create', projectId, title },
    options,
  );
  useWebStore.getState().rememberPiRouting(deviceId, [data.session]);
  return data.session;
}

export async function getPiSession(
  deviceId: string,
  sessionId: string,
  options: RequestSignalOptions = {},
): Promise<PiSession> {
  const data = await piCodingAgentSend<{ session: PiSession }>(
    deviceId,
    { operation: 'session.get', sessionId },
    options,
  );
  useWebStore.getState().rememberPiRouting(deviceId, [data.session]);
  return data.session;
}

export async function closePiSession(
  deviceId: string,
  sessionId: string,
  options: RequestSignalOptions = {},
): Promise<{ ok: true; sessionId: string }> {
  return await piCodingAgentSend<{ ok: true; sessionId: string }>(
    deviceId,
    { operation: 'session.close', sessionId },
    options,
  );
}

export async function regeneratePiSessionName(
  deviceId: string,
  sessionId: string,
  options: RequestSignalOptions = {},
): Promise<PiSession> {
  const data = await piCodingAgentSend<{ session: PiSession }>(
    deviceId,
    { operation: 'session.name.regenerate', sessionId },
    options,
  );
  return data.session;
}

export async function listPiChatHistory(deviceId: string, sessionId: string, options: RequestSignalOptions & { afterMessageId?: string } = {}): Promise<PiChatHistory> {
  const { afterMessageId, ...requestOptions } = options;
  return await piCodingAgentSend<PiChatHistory>(deviceId, { operation: 'chat.history', sessionId, ...(afterMessageId ? { afterMessageId } : {}) }, requestOptions);
}

export type PiRelayEventBaseline = { sessionId: string; messageId: string };

export function piEventsURL(deviceId: string, sessionId: string, baseline?: PiRelayEventBaseline): string {
  const params = new URLSearchParams({ sessionId });
  if (baseline) {
    params.set("baselineSessionId", baseline.sessionId);
    params.set("baselineMessageId", baseline.messageId);
  }
  return `/api/devices/${encodeURIComponent(deviceId)}/coding-agent/events?${params.toString()}`;
}

// Pi 直连操作集合：Cloud 需要观察或落表的操作留在中继（目录同步、完成通知，
// ADR-0097）。Agent 侧会再校验一次，这里只是本地预筛。
const PI_DIRECT_READ_OPERATIONS = new Set(["chat.history", "model.list", "approval.list", "approval.history"]);
const PI_DIRECT_WRITE_OPERATIONS = new Set(["model.set", "approval.respond", "approval.clear"]);

// piDirectAgentCommand 把一条公开 Pi 请求换成 Agent 命令（cwd + nativeId），
// 供直连数据面使用。目录同步、提示提交和名称再生成始终走中继；缺少路由信息
// 的会话（例如还没水合的深链接）也走中继。返回 null 表示该请求不走直连。
function piDirectAgentCommand(request: PiCodingAgentRequest, level: DirectLevel, routing: { nativeId: string; directory: string; projectId: string }): { payload: DirectPayload; isRead: boolean } | null {
  const operation = request.operation;
  const isRead = PI_DIRECT_READ_OPERATIONS.has(operation);
  if (!isRead && !(level !== "readOnly" && PI_DIRECT_WRITE_OPERATIONS.has(operation))) return null;
  const cmd: Record<string, unknown> = { operation, cwd: routing.directory, nativeId: routing.nativeId };
  switch (operation) {
    case "chat.history":
      // 增量锚点必须随直连命令一起发送，否则直连会退化成整窗拉取。
      if (request.afterMessageId) cmd.afterMessageId = request.afterMessageId;
      break;
    case "chat.prompt":
      cmd.prompt = request.prompt;
      break;
    case "model.set":
      cmd.providerId = request.providerId;
      cmd.modelId = request.modelId;
      cmd.thinkingLevel = request.thinkingLevel;
      break;
    case "approval.respond":
      cmd.approvalId = request.approvalId;
      cmd.decision = request.decision;
      break;
    case "approval.history":
      cmd.offset = request.offset;
      cmd.limit = request.limit;
      break;
  }
  // Agent 的 scope 校验要求信封携带 projectId，且 projectPath 与 cwd 一致。
  return { payload: { method: "POST", path: "/cm/coding-agent", projectPath: routing.directory, projectID: routing.projectId, body: cmd }, isRead };
}

// translateDirectPiBody 把直连响应里的原生会话 id 翻译回公开 id。中继上由
// Cloud 做同样的改写（approval.list/history），这里只触碰 sessionId 字段。
function translateDirectPiBody<T>(body: T, nativeId: string, sessionId: string): T {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const next: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) next[key] = key === "sessionId" && item === nativeId ? sessionId : walk(item);
      return next;
    }
    return value;
  };
  return walk(body) as T;
}

export async function promptPiChat(deviceId: string, sessionId: string, prompt: string, options: RequestSignalOptions = {}): Promise<void> {
  await piCodingAgentSend<{ accepted: true }>(deviceId, { operation: 'chat.prompt', sessionId, prompt }, options);
}

export async function cancelPiChat(deviceId: string, sessionId: string, options: RequestSignalOptions = {}): Promise<void> {
  await piCodingAgentSend<{ canceled: true }>(deviceId, { operation: 'chat.cancel', sessionId }, options);
}

export async function listPiApprovals(deviceId: string, sessionId: string, options: RequestSignalOptions = {}): Promise<PiApprovalList> {
  const data = await piCodingAgentSend<unknown>(deviceId, { operation: 'approval.list', sessionId }, options);
  const parsed = parsePiApprovalList(data, sessionId);
  if (!parsed) throw new Error('coding-agent approval.list response is malformed');
  return parsed;
}

export async function respondPiApproval(deviceId: string, sessionId: string, approvalId: string, decision: PiApprovalDecision, options: RequestSignalOptions = {}): Promise<void> {
  const data = await piCodingAgentSend<unknown>(deviceId, { operation: 'approval.respond', sessionId, approvalId, decision }, options);
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 || (data as { ok?: unknown }).ok !== true || (data as { approvalId?: unknown }).approvalId !== approvalId) {
    throw new Error('coding-agent approval.respond response is malformed');
  }
}

export async function clearPiApprovals(deviceId: string, sessionId: string, options: RequestSignalOptions = {}): Promise<void> {
  const data = await piCodingAgentSend<unknown>(deviceId, { operation: 'approval.clear', sessionId }, options);
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 1 || (data as { cleared?: unknown }).cleared !== true) {
    throw new Error('coding-agent approval.clear response is malformed');
  }
}

export async function listPiApprovalHistory(deviceId: string, sessionId: string, offset: number, limit: number, options: RequestSignalOptions = {}): Promise<PiApprovalHistory> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('invalid approval history page');
  }
  const data = await piCodingAgentSend<unknown>(deviceId, { operation: 'approval.history', sessionId, offset, limit }, options);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('coding-agent approval.history response is malformed');
  const result = data as Record<string, unknown>;
  if (Object.keys(result).some((key) => !['items', 'offset', 'total'].includes(key)) || !Array.isArray(result.items) || result.offset !== offset || !Number.isSafeInteger(result.total) || Number(result.total) < offset + result.items.length || Number(result.total) > 10_000 || result.items.length > limit) {
    throw new Error('coding-agent approval.history response is malformed');
  }
  const items = result.items.map((item) => parsePiApprovalHistoryItem(item, sessionId));
  if (items.some((item) => item === null)) throw new Error('coding-agent approval.history response is malformed');
  return { items: items as PiApprovalHistoryItem[], offset, total: Number(result.total) };
}

function parsePiApprovalHistoryItem(value: unknown, sessionId: string): PiApprovalHistoryItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const allowed = new Set(['id', 'sessionId', 'tool', 'path', 'command', 'decision', 'decisionSource', 'status', 'error', 'requestedAt', 'decidedAt', 'startedAt', 'finishedAt', 'durationMs', 'providerId', 'modelId', 'policy', 'reason', 'reviewerOutcome', 'reviewerDurationMs']);
  if (Object.keys(item).some((key) => !allowed.has(key)) || typeof item.id !== 'string' || !item.id.startsWith('pitr_') || item.sessionId !== sessionId) return null;
  if (!['read', 'write', 'edit', 'bash'].includes(String(item.tool)) || !['pending', 'running', 'succeeded', 'failed', 'canceled', 'timed_out', 'rejected', 'expired'].includes(String(item.status))) return null;
  if (typeof item.requestedAt !== 'string' || !Number.isFinite(Date.parse(item.requestedAt))) return null;
  if (item.decision !== undefined && !['once', 'session', 'reject'].includes(String(item.decision))) return null;
  if (item.decisionSource !== undefined && !['user', 'session_rule', 'llm', 'policy'].includes(String(item.decisionSource))) return null;
  if ((item.decision === undefined) !== (item.decisionSource === undefined)) return null;
  if (item.tool === 'bash') {
    if (typeof item.command !== 'string' || !item.command || item.path !== undefined) return null;
  } else if (typeof item.path !== 'string' || !item.path || item.command !== undefined) return null;
  for (const key of ['decidedAt', 'startedAt', 'finishedAt'] as const) {
    if (item[key] !== undefined && (typeof item[key] !== 'string' || !Number.isFinite(Date.parse(String(item[key]))))) return null;
  }
  if (item.durationMs !== undefined && (!Number.isSafeInteger(item.durationMs) || Number(item.durationMs) < 0)) return null;
  if (item.reviewerDurationMs !== undefined && (!Number.isSafeInteger(item.reviewerDurationMs) || Number(item.reviewerDurationMs) < 0 || item.reviewerOutcome === undefined)) return null;
  for (const key of ['error', 'providerId', 'modelId', 'policy', 'reason'] as const) {
    if (item[key] !== undefined && typeof item[key] !== 'string') return null;
  }
  if (item.reviewerOutcome !== undefined && !['allow', 'reject', 'escalate', 'error'].includes(String(item.reviewerOutcome))) return null;
  return item as PiApprovalHistoryItem;
}

export async function listPiModels(
  deviceId: string,
  sessionId: string,
  options: RequestSignalOptions = {},
): Promise<PiModelCatalog> {
  return await piCodingAgentSend<PiModelCatalog>(
    deviceId,
    { operation: 'model.list', sessionId },
    options,
  );
}

export async function setPiModel(
  deviceId: string,
  sessionId: string,
  providerId: string,
  modelId: string,
  thinkingLevel: PiThinkingLevel,
  options: RequestSignalOptions = {},
): Promise<PiModelSelection> {
  const data = await piCodingAgentSend<{ model: PiModelSelection }>(
    deviceId,
    { operation: 'model.set', sessionId, providerId, modelId, thinkingLevel },
    options,
  );
  if (!isPiModelSelection(data?.model)) throw new Error('coding-agent model.set response is malformed');
  return { providerId: data.model.providerId.trim(), modelId: data.model.modelId.trim(), thinkingLevel: data.model.thinkingLevel };
}

function isPiModelSelection(value: unknown): value is PiModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const model = value as Record<string, unknown>;
  return typeof model.providerId === 'string' && Boolean(model.providerId.trim())
    && typeof model.modelId === 'string' && Boolean(model.modelId.trim())
    && (model.thinkingLevel === undefined || isPiThinkingLevel(model.thinkingLevel));
}

export function isPiThinkingLevel(value: unknown): value is PiThinkingLevel {
  return value === 'off' || value === 'minimal' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max';
}

export function isValidPiSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('pis_');
}

export function isValidPiOperation(value: unknown): value is PiCodingAgentOperation {
  return (
    value === 'project.list' ||
    value === 'session.list' ||
    value === 'session.create' ||
    value === 'session.get' ||
    value === 'session.close' ||
    value === 'session.name.regenerate' ||
    value === 'chat.history' ||
    value === 'chat.prompt' ||
    value === 'chat.cancel' ||
    value === 'model.list' ||
    value === 'model.set' ||
    value === 'approval.list' ||
    value === 'approval.respond' ||
    value === 'approval.clear' ||
    value === 'approval.history'
  );
}
