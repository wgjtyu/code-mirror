import { clientID } from "./clientIdentity";
import { emitDirectDiagnostic } from "./directDiagnostics";
export const DIRECT_VERSION = 1;
export const DIRECT_LABEL = "code-mirror-direct-v1";
export const DIRECT_HEADER_BYTES = 20;
export const DIRECT_MAX_PAYLOAD = 16 * 1024;
export const DIRECT_MAX_ENVELOPE = 60 * 1024 * 1024;
export const DIRECT_MAX_DECOMPRESSED = 60 * 1024 * 1024;
const DIRECT_MAX_IN_PROGRESS = DIRECT_MAX_ENVELOPE;
const CONNECT_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 240_000;
const CLOSE_EARLY_MS = 5_000;
const EVENT_RETRY_MAX_MS = 30_000;
const PING_INTERVAL_MS = 20_000;
// PING_TIMEOUT_MS 限制一次 ping 等待任何入站帧的时间。超过它说明数据通道已经
// 静默失效（半开连接、NAT 重绑定或对端发送循环停住），必须关闭并回退中继。
const PING_TIMEOUT_MS = 20_000;
const CANCELED_REQUEST_CAP = 128;
const MESSAGE_QUEUE_MAX_FRAMES = 128;
const MESSAGE_QUEUE_MAX_BYTES = 16 * 1024 * 1024;
// 直连请求走单条控制帧，所以正文必须落在 SCTP 单条消息限制以内。超限的写入
// 退回中继，不在数据面上分片。
export const DIRECT_MAX_REQUEST_BODY_BYTES = 32 * 1024;
// 租约续期在剩余寿命过半时发起，因此一条常驻连接每个租约周期只续期一次。
const RENEW_AT_FRACTION = 0.5;
const RENEW_MIN_DELAY_MS = 30_000;
// 与 protocol.MaxDirectLeaseDuration 保持一致。Cloud 默认签发 30 分钟租约，
// 浏览器在剩余寿命过半时续期（ADR-0094），所以这里不能再用旧的 15 分钟默认值
// 当上限，否则每条正常应答都会被判为非法。
const MAX_DIRECT_LEASE_MS = 12 * 60 * 60_000;
// 与 protocol.MaxDirectSTUNURLs 保持一致。
export const DIRECT_MAX_STUN_URLS = 8;
const STUN_PROBE_TIMEOUT_MS = 2_000;
const STUN_PROBE_CACHE_MS = 5 * 60_000;
// ICE_REFLEXIVE_GRACE_MS 是收到第一个反射候选后的宽限。实测完整收集在 0.35 s
// 左右完成，但个别 STUN 服务器偶发无响应会让 gatheringState 长期停在 gathering。
// 拿到公网映射后再等这一小段就发 offer，不再等 complete（ADR-0147）。
const ICE_REFLEXIVE_GRACE_MS = 400;

export type DirectEnvelope = {
  id?: string;
  type?: string;
  method?: string;
  path?: string;
  query?: string;
  projectId?: string;
  projectPath?: string;
  subscriptionId?: string;
  event?: string;
  body?: unknown;
  headers?: Record<string, string>;
  status?: number;
  ok?: boolean;
  error?: string;
  timeoutMs?: number;
};

const EVENT_SEQUENCE_HEADER = "x-code-mirror-event-sequence";
const EVENT_EPOCH_HEADER = "x-code-mirror-event-epoch";

function eventCursor(headers?: Record<string, string>): { epoch: string; sequence: number } | undefined {
  if (!headers) return undefined;
  let epoch: string | undefined;
  let sequence: number | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") continue;
    if (name.toLowerCase() === EVENT_EPOCH_HEADER && /^[A-Za-z0-9_-]{16,128}$/.test(value)) {
      epoch = value;
    }
    if (name.toLowerCase() === EVENT_SEQUENCE_HEADER && /^[1-9]\d*$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) {
        sequence = parsed;
      }
    }
  }
  return epoch !== undefined && sequence !== undefined ? { epoch, sequence } : undefined;
}

export type DirectPayload = {
  method: string;
  path: string;
  query?: string;
  projectPath?: string;
  projectID?: string;
  body?: unknown;
  headers?: Record<string, string>;
};
// 直连数据面只服务 Pi；控制消息带 target 字段，Agent 侧按它
// 分发，Pi 的那条分支作为后续扩展点保留（ADR-0094）。
export type DirectTarget = "pi";
export type DirectTransportState = "unavailable" | "warming" | "ready" | "closed";
// 租约等级：只读租约只放行读请求，可写租约才放行与中继相同范围的写入。
export type DirectLevel = "readOnly" | "writable";

export class DirectTransportUnavailableError extends Error {
  // attempted 表示这条请求已经交给了数据面，Agent 可能已经执行过它。写入在这
  // 种失败下不能在中继上重放，否则会重复副作用（ADR-0029、ADR-0094）。
  readonly attempted: boolean;
  constructor(message = "direct transport unavailable", attempted = false) {
    super(message);
    this.name = "DirectTransportUnavailableError";
    this.attempted = attempted;
  }
}

type Frame = {
  kind: number;
  streamId: number;
  chunkIndex: number;
  total: number;
  final: boolean;
  payload: Uint8Array;
};

type PartialFrame = {
  kind: number;
  total: number;
  next: number;
  bytes: Uint8Array[];
  size: number;
};

export function parseDirectFrame(data: ArrayBuffer | Uint8Array): Frame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length <= DIRECT_HEADER_BYTES) throw new Error("direct frame payload is required");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[2];
  const stream = view.getBigUint64(4, false);
  const total = view.getUint32(16, false);
  const payload = bytes.slice(DIRECT_HEADER_BYTES);
  const valid = bytes[0] === DIRECT_VERSION
    && (bytes[1] === 1 || bytes[1] === 2)
    && bytes[3] === 0
    && (flags & ~1) === 0
    && stream !== 0n
    && stream <= BigInt(Number.MAX_SAFE_INTEGER)
    && total > 0
    && total <= DIRECT_MAX_ENVELOPE
    && payload.length <= DIRECT_MAX_PAYLOAD
    && payload.length <= total;
  if (!valid) throw new Error("invalid direct frame");
  return { kind: bytes[1], streamId: Number(stream), chunkIndex: view.getUint32(12, false), total, final: (flags & 1) !== 0, payload };
}

export class DirectFrameReassembler {
  private partial = new Map<string, PartialFrame>();
  private inProgress = 0;
  constructor(private readonly onFailure: () => void = () => {}) {}

  push(data: ArrayBuffer | Uint8Array): { kind: number; streamId: number; bytes: Uint8Array } | null {
    try {
      const frame = parseDirectFrame(data);
      const key = `${frame.kind}:${frame.streamId}`;
      let partial = this.partial.get(key);
      if (!partial) {
        if (frame.chunkIndex !== 0 || frame.total > DIRECT_MAX_IN_PROGRESS || this.inProgress + frame.total > DIRECT_MAX_IN_PROGRESS) {
          throw new Error("invalid direct frame order");
        }
        partial = { kind: frame.kind, total: frame.total, next: 0, bytes: [], size: 0 };
        this.partial.set(key, partial);
        this.inProgress += frame.total;
      }
      if (partial.total !== frame.total || partial.next !== frame.chunkIndex || partial.size + frame.payload.length > partial.total) {
        throw new Error("invalid direct frame sequence");
      }
      partial.bytes.push(frame.payload);
      partial.size += frame.payload.length;
      partial.next++;
      if (!frame.final) return null;
      if (partial.size !== partial.total) throw new Error("invalid direct final frame size");
      const bytes = new Uint8Array(partial.total);
      let offset = 0;
      for (const chunk of partial.bytes) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      this.partial.delete(key);
      this.inProgress -= partial.total;
      return { kind: frame.kind, streamId: frame.streamId, bytes };
    } catch (error) {
      this.partial.clear();
      this.inProgress = 0;
      this.onFailure();
      throw error;
    }
  }
}

export async function decodeDirectEnvelope(data: Uint8Array, maxOutputBytes = DIRECT_MAX_DECOMPRESSED): Promise<DirectEnvelope> {
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(Uint8Array.from(data).buffer);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxOutputBytes) throw new Error("direct envelope exceeds decompressed size limit");
      chunks.push(value);
    }
    complete = true;
  } finally {
    if (!complete) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid direct envelope");
  return parsed as DirectEnvelope;
}

// DirectCandidateInfo 是 ICE 选中的一端候选。address/port 是网络地址，type 是
// host、srflx、prflx 或 relay，server 是产生 srflx 候选的 STUN 服务器。
export type DirectCandidateInfo = {
  address: string;
  port: number;
  protocol: string;
  type: string;
  networkType?: string;
  server?: string;
};

// DirectConnectionInfo 是连接信息面板展示的快照（ADR-0094）。它只描述本浏览器
// 到设备的直连通道，中继信息由 Cloud 侧决定，不在这里。
export type DirectConnectionInfo = {
  state: DirectTransportState;
  level: DirectLevel;
  leaseId?: string;
  expiresAt?: number;
  stunServers: string[];
  local?: DirectCandidateInfo;
  remote?: DirectCandidateInfo;
  bytesSent?: number;
  bytesReceived?: number;
  rttMs?: number;
  lastCloseReason?: string;
  lastCloseAt?: number;
};

type Pending = {
  resolve: (value: DirectEnvelope) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abort?: () => void;
};
// DirectRequest 是数据面上的一条请求。正文随控制帧发送，因此不与响应共用
// 分帧通道。
type DirectRequest = DirectPayload & { target: DirectTarget };
type CanceledControl = { subscriptionId?: string };
type DirectConfig = { enabled: boolean; stunUrls: string[]; readOnly?: boolean };
// WarmStage 是建立流程的阶段名。诊断日志用它标明失败位置，避免所有失败都被
// 压成同一个 warm_failed（ADR-0136）。
type WarmStage = "config" | "stun_probe" | "ice_gather" | "offer" | "ready";
// WarmStageTimings 是各阶段的累计耗时，单位毫秒，基准是 warm() 开始时刻。
type WarmStageTimings = { configMs: number; stunMs: number; iceMs: number; offerMs: number; readyMs: number };
type DirectAnswer = { leaseId: string; answerSdp: string; expiresAt: string };

class Transport {
  state: DirectTransportState = "closed";
  level: DirectLevel = "readOnly";
  // connectedAt 是最近一次进入 ready 的时间，用来在关闭时记录连接存活时长。
  private connectedAt = 0;
  private pc?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private leaseId?: string;
  private expiresAt = 0;
  private stunServers: string[] = [];
  private lastCloseReason?: string;
  private lastCloseAt = 0;
  private pending = new Map<number, Pending>();
  private canceled = new Map<number, CanceledControl>();
  private nextID = 1;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private renewTimer?: ReturnType<typeof setTimeout>;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private rejectReady?: (reason: Error) => void;
  private resolveReady?: () => void;
  private warmController?: AbortController;
  private generation = 0;
  private messageChain = Promise.resolve();
  private queuedMessageFrames = 0;
  private queuedMessageBytes = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private reassembler = new DirectFrameReassembler(() => this.close("invalid_frame"));
  // pendingPing 记录一次尚未收到任何入站帧的 ping。任何入站帧都算存活证明。
  private pendingPing?: { id: number; timer: ReturnType<typeof setTimeout> };
  constructor(readonly deviceId: string, private readonly notify: () => void) {}

  async warm(): Promise<void> {
    if (this.state === "ready" || this.state === "warming" || this.state === "unavailable") return;
    if (typeof RTCPeerConnection === "undefined" || typeof DecompressionStream === "undefined") {
      this.setState("unavailable");
      return;
    }
    this.setState("warming");
    const generation = ++this.generation;
    const controller = this.warmController = new AbortController();
    this.messageChain = Promise.resolve();
    // 阶段耗时按累计值记录，单阶段耗时由相邻两项相减得到。字段名是统计脚本的
    // 契约，改动要同步 scripts/direct-stun-report.sh（ADR-0136）。
    const startedAt = performance.now();
    const stages: WarmStageTimings = { configMs: 0, stunMs: 0, iceMs: 0, offerMs: 0, readyMs: 0 };
    const elapsed = () => Math.round(performance.now() - startedAt);
    let failStage: WarmStage = "config";
    let stunConfigured = 0;
    let stunReachable = 0;
    let stunCached = false;
    try {
      this.reassembler = new DirectFrameReassembler(() => this.close("invalid_frame"));
      const config = await this.fetchJSON<DirectConfig>(`/api/devices/${encodeURIComponent(this.deviceId)}/direct/config`, {}, controller.signal);
      if (!this.isCurrent(generation)) return;
      stages.configMs = elapsed();
      if (!config.enabled || !Array.isArray(config.stunUrls) || !config.stunUrls.every((url) => typeof url === "string")) {
        this.emitWarm({ outcome: "unavailable", failStage, stages, totalMs: elapsed(), stunConfigured: 0, stunReachable: 0, stunCached: false });
        this.setState("unavailable");
        return;
      }
      this.level = config.readOnly === false ? "writable" : "readOnly";
      stunConfigured = config.stunUrls.length;
      failStage = "stun_probe";
      const selection = await selectReachableSTUNServers(config.stunUrls, controller.signal);
      if (!this.isCurrent(generation)) return;
      stages.stunMs = elapsed();
      stunReachable = selection.reachable;
      stunCached = selection.cached;
      const stunUrls = selection.urls;
      this.stunServers = [...stunUrls];
      const pc = this.pc = new RTCPeerConnection({ iceServers: stunUrls.map((urls) => ({ urls })) });
      const channel = this.channel = pc.createDataChannel(DIRECT_LABEL, { ordered: true });
      channel.binaryType = "arraybuffer";
      channel.onmessage = (event) => this.enqueueMessage(generation, event.data);
      channel.onerror = () => {
        if (this.isCurrent(generation)) this.close("channel_error");
      };
      channel.onclose = () => {
        if (this.isCurrent(generation)) this.close("channel_closed");
      };
      pc.onconnectionstatechange = () => {
        if (!this.isCurrent(generation)) return;
        if (["failed", "closed"].includes(pc.connectionState)) this.close("connection_failed");
        if (pc.connectionState === "disconnected") {
          this.setTimer(() => {
            if (this.isCurrent(generation) && pc.connectionState === "disconnected") {
              this.close("connection_disconnected");
            }
          }, CONNECT_TIMEOUT_MS);
        }
      };
      const offer = await pc.createOffer();
      if (!this.isCurrent(generation)) return;
      await pc.setLocalDescription(offer);
      if (!this.isCurrent(generation)) return;
      // 收集阶段从这里开始，失败要归到 ice_gather，不能算在 STUN 探测上。
      failStage = "ice_gather";
      await this.waitICE(pc, controller.signal);
      if (!this.isCurrent(generation)) return;
      stages.iceMs = elapsed();
      failStage = "offer";
      const offerSdp = pc.localDescription?.sdp;
      if (!offerSdp) throw new DirectTransportUnavailableError();
      const answer = await this.fetchJSON<DirectAnswer>(`/api/devices/${encodeURIComponent(this.deviceId)}/direct/offer`, { method: "POST", body: JSON.stringify({ offerSdp, clientId: clientID() }) }, controller.signal);
      if (!this.isCurrent(generation)) return;
      // offerMs 包含 Cloud 到 Agent 的整段信令往返，因此它是建立耗时里最容易被
      // 外部因素拖长的一段。
      stages.offerMs = elapsed();
      failStage = "ready";
      if (typeof answer.leaseId === "string" && answer.leaseId) this.leaseId = answer.leaseId;
      const expiry = Date.parse(answer.expiresAt);
      if (!this.leaseId || typeof answer.answerSdp !== "string" || !answer.answerSdp || !Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + MAX_DIRECT_LEASE_MS) {
        throw new DirectTransportUnavailableError("invalid direct answer");
      }
      this.expiresAt = expiry;
      await pc.setRemoteDescription({ type: "answer", sdp: answer.answerSdp });
      if (!this.isCurrent(generation)) return;
      this.expiryTimer = this.setTimer(() => this.close("expired"), Math.max(0, expiry - Date.now() - CLOSE_EARLY_MS));
      this.scheduleRenewal();
      await this.waitReady(controller.signal);
      stages.readyMs = elapsed();
      const stats = await this.diagnosticStats(pc);
      // 成功时 failStage 留空：它只描述失败位置，成功用 readyMs 表达。
      this.emitWarm({ outcome: "ready", failStage: "", stages, totalMs: stages.readyMs, stunConfigured, stunReachable, stunCached, stats });
    } catch (error) {
      if (this.isCurrent(generation)) {
        const detail = error instanceof Error ? error.message : String(error);
        const unavailable = error instanceof DirectConfigUnavailableError;
        this.emitWarm({ outcome: unavailable ? "unavailable" : "failed", failStage, stages, totalMs: elapsed(), stunConfigured, stunReachable, stunCached, detail });
        // 用阶段名和原始错误补充关闭原因，日志里能区分慢、拒绝和网络失败。
        this.close("warm_failed", `${failStage}: ${detail}`);
        if (unavailable) this.setState("unavailable");
      }
    } finally {
      if (this.warmController === controller) this.warmController = undefined;
    }
  }

  request(target: DirectTarget, payload: DirectPayload, signal?: AbortSignal): Promise<DirectEnvelope> {
    if (this.state !== "ready" || !this.channel || this.channel.readyState !== "open") return Promise.reject(new DirectTransportUnavailableError());
    if (signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    if (this.pending.size >= 32) return Promise.reject(new DirectTransportUnavailableError("direct request limit reached"));
    const id = this.nextID++;
    return new Promise((resolve, reject) => {
      let pending!: Pending;
      const fail = (error: Error, sendCancel = false) => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        if (sendCancel) this.rememberCanceled(id);
        clearTimeout(pending.timer);
        pending.abort?.();
        if (sendCancel) {
        try {
          this.send({ type: "cancel", id });
        } catch {}
        }
        reject(error);
      };
      const cancel = () => fail(new DOMException("aborted", "AbortError"), true);
      pending = {
        resolve,
        reject,
        timer: setTimeout(() => fail(new DirectTransportUnavailableError("direct request timed out", true), true), REQUEST_TIMEOUT_MS),
        abort: () => signal?.removeEventListener("abort", cancel),
      };
      this.pending.set(id, pending);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else {
        try {
          this.send({
            type: "request",
            id,
            target,
            method: payload.method,
            path: payload.path,
            query: payload.query,
            projectPath: payload.projectPath,
            projectID: payload.projectID,
            body: payload.body,
            headers: payload.headers,
            timeoutMs: REQUEST_TIMEOUT_MS,
          });
        } catch (error) {
          fail(error instanceof Error ? error : new DirectTransportUnavailableError());
        }
      }
    });
  }

  // scheduleRenewal 在租约剩余寿命过半时续期。续期失败会让连接关闭并回退到
  // 中继，下一次可用请求会重新建立连接。
  private scheduleRenewal() {
    clearTimeout(this.renewTimer);
    this.renewTimer = undefined;
    if (!this.leaseId || this.state === "unavailable") return;
    const remaining = this.expiresAt - Date.now() - CLOSE_EARLY_MS;
    if (remaining <= 0) return;
    const delay = Math.max(RENEW_MIN_DELAY_MS, remaining * RENEW_AT_FRACTION);
    this.renewTimer = this.setTimer(() => { void this.renew(); }, delay);
  }

  private async renew() {
    const leaseId = this.leaseId;
    if (!leaseId || this.state !== "ready") return;
    try {
      const answer = await this.fetchJSON<DirectAnswer>(`/api/devices/${encodeURIComponent(this.deviceId)}/direct/renew`, { method: "POST", body: JSON.stringify({ leaseId, clientId: clientID() }) }, undefined);
      if (this.leaseId !== leaseId) return;
      const expiry = Date.parse(answer.expiresAt);
      if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new DirectTransportUnavailableError("invalid direct renewal");
      this.expiresAt = expiry;
      clearTimeout(this.expiryTimer);
      this.expiryTimer = this.setTimer(() => this.close("expired"), Math.max(0, expiry - Date.now() - CLOSE_EARLY_MS));
      this.scheduleRenewal();
    } catch {
      // 无法重新授权就不再使用这条连接：中继仍是可用路径。
      if (this.leaseId === leaseId) this.close("renew_failed");
    }
  }

  close(reason = "closed", detail?: string) {
    const previousState = this.state;
    const level = this.level;
    const livedMs = this.connectedAt ? Date.now() - this.connectedAt : undefined;
    this.connectedAt = 0;
    this.generation++;
    this.lastCloseReason = reason;
    this.lastCloseAt = Date.now();
    this.warmController?.abort();
    this.warmController = undefined;
    const leaseId = this.leaseId;
    this.leaseId = undefined;
    clearTimeout(this.expiryTimer);
    clearTimeout(this.renewTimer);
    clearTimeout(this.readyTimer);
    this.settlePendingPing();
    this.renewTimer = undefined;
    this.readyTimer = undefined;
    this.expiresAt = 0;
    this.level = "readOnly";
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.rejectReady?.(new DirectTransportUnavailableError());
    this.rejectReady = undefined;
    this.resolveReady = undefined;
    this.channel?.close();
    this.pc?.close();
    this.channel = undefined;
    this.pc = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.abort?.();
      pending.reject(new DirectTransportUnavailableError("direct transport closed", true));
    }
    this.pending.clear();
    this.canceled.clear();
    if (this.state !== "unavailable") this.setState("closed");
    // warm_failed 已由 emitWarm 记录并带上阶段耗时，不重复输出。其他关闭原因
    // （ping_timeout、expired、renew_failed 等）在这里记录，用于统计断开分布。
    if (reason !== "warm_failed") {
      emitDirectDiagnostic("info", "frontend direct close", {
        event: "close",
        deviceId: this.deviceId,
        reason,
        detail: detail ? detail.slice(0, 200) : undefined,
        previousState,
        level,
        livedMs,
      });
    }
    if (leaseId) {
      void fetch(`/api/devices/${encodeURIComponent(this.deviceId)}/direct/close`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leaseId, reason }),
      }).catch(() => undefined);
    }
  }

  // info 读取当前直连状态。连接就绪时额外读一次 getStats，取出 ICE 选中的候选
  // 对、对端地址和流量计数，供设置面板的连接信息展示（ADR-0094）。
  async info(): Promise<DirectConnectionInfo> {
    const info: DirectConnectionInfo = {
      state: this.state,
      level: this.level,
      leaseId: this.leaseId,
      expiresAt: this.leaseId ? this.expiresAt : undefined,
      stunServers: [...this.stunServers],
      lastCloseReason: this.lastCloseReason,
      lastCloseAt: this.lastCloseAt || undefined,
    };
    const pc = this.pc;
    if (this.state !== "ready" || !pc) return info;
    try {
      const report = await pc.getStats();
      // getStats 是异步的，读取前确认通道没有换成另一条。
      if (this.pc !== pc || this.state !== "ready") return info;
      return { ...info, ...readConnectionStats(report) };
    } catch {
      return info;
    }
  }
  closeReason(): string | undefined {
    return this.lastCloseReason;
  }
  // emitWarm 输出一条建立诊断。字段名与 scripts/direct-stun-report.sh 对齐，
  // 统计脚本依赖它们，改名前先改脚本（ADR-0136）。
  private emitWarm(payload: {
    outcome: "ready" | "failed" | "unavailable";
    // 成功时为空字符串。
    failStage: WarmStage | "";
    stages: WarmStageTimings;
    totalMs: number;
    stunConfigured: number;
    stunReachable: number;
    stunCached: boolean;
    detail?: string;
    stats?: Partial<DirectConnectionInfo>;
  }) {
    // 只有真正的失败用 warn；outcome=unavailable 是 Cloud 主动关闭直连，不是故障。
    emitDirectDiagnostic(payload.outcome === "failed" ? "warn" : "info", "frontend direct warm", {
      event: "warm",
      deviceId: this.deviceId,
      outcome: payload.outcome,
      failStage: payload.failStage,
      totalMs: payload.totalMs,
      configMs: payload.stages.configMs,
      stunMs: payload.stages.stunMs,
      iceMs: payload.stages.iceMs,
      offerMs: payload.stages.offerMs,
      readyMs: payload.stages.readyMs,
      stunConfigured: payload.stunConfigured,
      stunReachable: payload.stunReachable,
      stunCached: payload.stunCached,
      detail: payload.detail ? payload.detail.slice(0, 200) : undefined,
      // 用 leaseLevel 而不是 level，避免与日志级别混淆。
      leaseLevel: this.level,
      localType: payload.stats?.local?.type,
      remoteType: payload.stats?.remote?.type,
      localProtocol: payload.stats?.local?.protocol,
      remoteProtocol: payload.stats?.remote?.protocol,
      rttMs: payload.stats?.rttMs,
    });
  }
  // diagnosticStats 只读取诊断需要的字段。读取失败不影响已建立的连接。
  private async diagnosticStats(pc: RTCPeerConnection): Promise<Partial<DirectConnectionInfo>> {
    try {
      if (this.pc !== pc) return {};
      const report = await pc.getStats();
      if (this.pc !== pc) return {};
      return readConnectionStats(report);
    } catch {
      return {};
    }
  }
  private setState(state: DirectTransportState) {
    if (state === "ready" && this.state !== "ready") this.connectedAt = Date.now();
    this.state = state;
    this.notify();
  }
  private isCurrent(generation: number) {
    return this.generation === generation;
  }

  private setTimer(callback: () => void, delay: number) {
    let timer!: ReturnType<typeof setTimeout>;
    timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, delay);
    this.timers.add(timer);
    return timer;
  }
  private send(value: Record<string, unknown>) {
    if (!this.channel || this.channel.readyState !== "open") throw new DirectTransportUnavailableError();
    this.channel.send(JSON.stringify(value));
  }

  private rememberCanceled(id: number, canceled: CanceledControl = {}) {
    this.canceled.set(id, canceled);
    if (this.canceled.size > CANCELED_REQUEST_CAP) {
      this.canceled.delete(this.canceled.keys().next().value!);
    }
  }
  private enqueueMessage(generation: number, data: unknown) {
    const bytes = typeof data === "string"
      ? new TextEncoder().encode(data).byteLength
      : data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        ? data.byteLength
        : 0;
    if (++this.queuedMessageFrames > MESSAGE_QUEUE_MAX_FRAMES || (this.queuedMessageBytes += bytes) > MESSAGE_QUEUE_MAX_BYTES) {
      this.queuedMessageFrames--;
      this.queuedMessageBytes -= bytes;
      this.close("message_queue_overflow");
      return;
    }
    this.messageChain = this.messageChain
      .then(() => this.message(generation, data))
      .catch(() => undefined)
      .finally(() => {
        this.queuedMessageFrames--;
        this.queuedMessageBytes -= bytes;
      });
  }
  private async message(generation: number, data: unknown) {
    try {
      if (!this.isCurrent(generation)) return;
      // 任何入站帧都是存活证明，包括 pong、控制响应和事件。
      this.settlePendingPing();
      emitActivity(this.deviceId);
      if (typeof data === "string") {
        const control = JSON.parse(data) as DirectEnvelope;
        if (control.type === "ready") {
          if (this.state === "warming") {
            this.setState("ready");
            this.resolveReady?.();
          }
          return;
        }
        const id = Number(control.id);
        const pending = this.pending.get(id);
        if (control.type === "pong") return;
        if (control.type === "subscribe" || control.type === "error") {
          const canceled = Number.isSafeInteger(id) ? this.canceled.get(id) : undefined;
          if (canceled) {
            if (canceled.subscriptionId && control.type === "subscribe" && typeof control.subscriptionId === "string" && control.subscriptionId) {
              this.unsubscribe(control.subscriptionId);
            }
            return;
          }
          if (!Number.isSafeInteger(id) || !pending) throw new Error("unexpected direct control response");
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.abort?.();
          pending.resolve(control);
          return;
        }
        throw new Error("unexpected direct control");
      }
      const complete = this.reassembler.push(data instanceof ArrayBuffer ? data : new Uint8Array(data as ArrayBufferLike));
      if (!complete) return;
      const envelope = await decodeDirectEnvelope(complete.bytes);
      if (generation !== this.generation) return;
      if (complete.kind === 2) { emitEvent(this.deviceId, envelope); return; }
      const id = Number(envelope.id);
      const pending = this.pending.get(id);
      if (Number.isSafeInteger(id) && this.canceled.has(id)) return;
      if (!Number.isSafeInteger(id) || !pending) throw new Error("unexpected direct response");
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.abort?.();
      pending.resolve(envelope);
    } catch {
      if (generation === this.generation) this.close("message_error");
    }
  }
  async subscribe(subscriptionId: string, target: DirectTarget = "pi", query = ""): Promise<DirectEnvelope> {
    return this.control({ type: "subscribe", subscriptionId, target, ...(query ? { query } : {}) });
  }
  unsubscribe(subscriptionId: string) {
    try {
      this.send({ type: "unsubscribe", subscriptionId });
    } catch {}
  }

  ping() {
    if (this.state !== "ready") return;
    if (this.pendingPing) {
      // 上一次 ping 到现在没有任何入站帧：数据通道已经静默失效。
      this.close("ping_timeout");
      return;
    }
    const id = this.nextID++;
    const timer = setTimeout(() => {
      if (this.pendingPing?.id !== id) return;
      this.pendingPing = undefined;
      this.close("ping_timeout");
    }, PING_TIMEOUT_MS);
    this.pendingPing = { id, timer };
    try {
      this.send({ type: "ping", id });
    } catch {
      this.settlePendingPing();
      this.close("ping_failed");
    }
  }
  // settlePendingPing 在任何入站帧到达时调用：数据通道仍然活着。
  private settlePendingPing() {
    if (!this.pendingPing) return;
    clearTimeout(this.pendingPing.timer);
    this.pendingPing = undefined;
  }
  private control(value: Record<string, unknown>): Promise<DirectEnvelope> {
    if (this.state !== "ready") return Promise.reject(new DirectTransportUnavailableError());
    const id = this.nextID++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const canceled = value.type === "subscribe" && typeof value.subscriptionId === "string"
          ? { subscriptionId: value.subscriptionId }
          : {};
        this.rememberCanceled(id, canceled);
        reject(new DirectTransportUnavailableError("direct control timed out"));
      }, CONNECT_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ ...value, id });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new DirectTransportUnavailableError());
      }
    });
  }
  private async fetchJSON<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = this.setTimer(() => controller.abort(), CONNECT_TIMEOUT_MS);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal, credentials: "include", cache: "no-store", headers: { "Content-Type": "application/json", ...init.headers } });
      if (!response.ok) {
        if (url.endsWith("/config") && [401, 403, 404].includes(response.status)) throw new DirectConfigUnavailableError();
        // 带上状态码，失败日志才能区分 Cloud 拒绝（429 租约饱和、503 设备离线）
        // 和网络错误。
        throw new DirectTransportUnavailableError(`direct request failed with HTTP ${response.status}`);
      }
      return response.json() as Promise<T>;
    } catch (error) {
      if (controller.signal.aborted) throw new DirectTransportUnavailableError("direct fetch timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      this.timers.delete(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  private waitICE(pc: RTCPeerConnection, signal: AbortSignal) {
    return waitForICEGathering(pc, signal, {
      set: (callback, delay) => this.setTimer(callback, delay),
      clear: (timer) => {
        clearTimeout(timer);
        this.timers.delete(timer);
      },
    });
  }

  private waitReady(signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new DirectTransportUnavailableError()); return; }
      if (this.state === "ready") return resolve();
      const finish = (error?: Error) => {
        clearTimeout(this.readyTimer);
        if (this.readyTimer) this.timers.delete(this.readyTimer);
        this.readyTimer = undefined;
        this.rejectReady = undefined;
        this.resolveReady = undefined;
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish(new DirectTransportUnavailableError());
      this.rejectReady = finish;
      this.resolveReady = () => finish();
      this.readyTimer = this.setTimer(() => finish(new DirectTransportUnavailableError("direct ready timed out")), CONNECT_TIMEOUT_MS);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

class DirectConfigUnavailableError extends DirectTransportUnavailableError {}

// ICEGatheringSource 是收集等待需要的最小 PeerConnection 接口。
export type ICEGatheringSource = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  readonly iceGatheringState: RTCIceGatheringState;
};

// DirectTimerScheduler 让收集等待可以注入定时器，便于单测。
export type DirectTimerScheduler = {
  set: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clear: (timer: ReturnType<typeof setTimeout>) => void;
};

// waitForICEGathering 等到“可以发 offer”为止，不等 gatheringState 变成
// complete。规则：
//   1. 已经在 complete 立即返回。
//   2. 收到第一个 srflx/prflx 后再等 ICE_REFLEXIVE_GRACE_MS 就返回。
//   3. 两者都没有则等满 CONNECT_TIMEOUT_MS 后报错。
// 一个无响应的 STUN 服务器会让 complete 长期不到来，实测 60% 的建立尝试死在
// 这里（ADR-0147）。只收到 host 候选时仍然继续等，因为纯 host 的 offer 跨网
// 络没有意义。
export function waitForICEGathering(
  source: ICEGatheringSource,
  signal: AbortSignal,
  timers: DirectTimerScheduler,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (source.iceGatheringState === "complete") {
      resolve();
      return;
    }
    if (signal.aborted) {
      reject(new DirectTransportUnavailableError());
      return;
    }
    let settled = false;
    let reflexive = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (deadline) timers.clear(deadline);
      if (grace) timers.clear(grace);
      source.removeEventListener("icecandidate", onCandidate);
      source.removeEventListener("icegatheringstatechange", onStateChange);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new DirectTransportUnavailableError());
    const onStateChange = () => {
      if (source.iceGatheringState === "complete") finish();
    };
    const onCandidate = (event: Event) => {
      const type = (event as RTCPeerConnectionIceEvent).candidate?.type;
      if (type !== "srflx" && type !== "prflx") return;
      if (reflexive) return;
      reflexive = true;
      // 已拿到公网映射，不再等剩余服务器。
      if (deadline) {
        timers.clear(deadline);
        deadline = undefined;
      }
      grace = timers.set(() => finish(), ICE_REFLEXIVE_GRACE_MS);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    source.addEventListener("icecandidate", onCandidate);
    source.addEventListener("icegatheringstatechange", onStateChange);
    deadline = timers.set(() => finish(new DirectTransportUnavailableError("ICE gathering timed out")), CONNECT_TIMEOUT_MS);
  });
}

// 探测缓存以 URL 列表为键，后台修改列表后旧缓存自然失效。
const stunProbeCache = new Map<string, { urls: string[]; expiresAt: number }>();

// probeSTUNServer 用一个只配置单个 STUN 服务器的连接做真实 ICE 收集。
// 收到 srflx 或 prflx 候选说明该服务器可达；ICE 收集完成或超时都算不可达。
async function probeSTUNServer(url: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || typeof RTCPeerConnection === "undefined") return false;
  const pc = new RTCPeerConnection({ iceServers: [{ urls: [url] }] });
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveProbe: (reachable: boolean) => void = () => {};
  const probe = new Promise<boolean>((resolve) => { resolveProbe = resolve; });
  const onCandidate = (event: RTCPeerConnectionIceEvent) => {
    const type = event.candidate?.type;
    if (type === "srflx" || type === "prflx") finishProbe(true);
  };
  const onGatheringState = () => {
    if (pc.iceGatheringState === "complete") finishProbe(false);
  };
  const onAbort = () => finishProbe(false);
  function finishProbe(reachable: boolean) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    pc.removeEventListener("icecandidate", onCandidate);
    pc.removeEventListener("icegatheringstatechange", onGatheringState);
    signal.removeEventListener("abort", onAbort);
    resolveProbe(reachable);
  }
  try {
    // 先注册监听再开始收集，否则会丢掉 setLocalDescription 期间产生的候选。
    pc.addEventListener("icecandidate", onCandidate);
    pc.addEventListener("icegatheringstatechange", onGatheringState);
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finishProbe(false), STUN_PROBE_TIMEOUT_MS);
    pc.createDataChannel("stun-probe");
    await pc.setLocalDescription(await pc.createOffer());
    // 已经结束收集（例如只有 host 候选）时不必等超时。
    if (pc.iceGatheringState === "complete") finishProbe(false);
    return await probe;
  } catch {
    return false;
  } finally {
    finishProbe(false);
    pc.close();
  }
}

// selectReachableSTUNServers 先探测再建连，只保留浏览器真正能用的服务器。
// ICE 收集会等待每个配置的服务器，剔除不可达项可以缩短真实连接的建立时间。
// 全部探测失败时保留完整列表，让真实 ICE 再试一次，最终由中继兜底。
//
// 返回值带上探测结果与缓存命中，供直连诊断区分“服务器不可达”和“探测开销”
// （ADR-0136）。
export type STUNSelection = { urls: string[]; reachable: number; cached: boolean };

export async function selectReachableSTUNServers(urls: string[], signal: AbortSignal): Promise<STUNSelection> {
  const bounded = urls.slice(0, DIRECT_MAX_STUN_URLS);
  if (bounded.length === 0) return { urls: bounded, reachable: 0, cached: false };
  const cacheKey = bounded.join(",");
  const cached = stunProbeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return { urls: cached.urls, reachable: cached.urls.length, cached: true };
  const results = await Promise.all(bounded.map(async (url) => ({ url, reachable: await probeSTUNServer(url, signal) })));
  if (signal.aborted) return { urls: bounded, reachable: 0, cached: false };
  const reachable = results.filter((result) => result.reachable).map((result) => result.url);
  // 只在有可用服务器时缓存，避免把一次网络抖动固定 5 分钟。
  if (reachable.length > 0) stunProbeCache.set(cacheKey, { urls: reachable, expiresAt: Date.now() + STUN_PROBE_CACHE_MS });
  return reachable.length > 0
    ? { urls: reachable, reachable: reachable.length, cached: false }
    : { urls: bounded, reachable: 0, cached: false };
}

// readConnectionStats 从 getStats 报告里取 ICE 选中的候选对、两端地址和流量计数。
// 浏览器之间字段有差异，缺字段就留空，不抛错。
function readConnectionStats(report: RTCStatsReport): Partial<DirectConnectionInfo> {
  const entries = new Map<string, any>();
  report.forEach((value: any) => {
    if (value && typeof value.id === "string") entries.set(value.id, value);
  });
  let transport: any;
  for (const value of entries.values()) {
    if (value.type === "transport") {
      transport = value;
      break;
    }
  }
  let pair = transport && typeof transport.selectedCandidatePairId === "string" ? entries.get(transport.selectedCandidatePairId) : undefined;
  if (!pair || pair.type !== "candidate-pair") {
    pair = [...entries.values()].find((value) => value.type === "candidate-pair" && value.nominated === true && value.state === "succeeded");
  }
  const roundTrip = numberField(pair?.currentRoundTripTime);
  return {
    local: candidateInfo(pair ? entries.get(String(pair.localCandidateId)) : undefined),
    remote: candidateInfo(pair ? entries.get(String(pair.remoteCandidateId)) : undefined),
    bytesSent: numberField(pair?.bytesSent) ?? numberField(transport?.bytesSent),
    bytesReceived: numberField(pair?.bytesReceived) ?? numberField(transport?.bytesReceived),
    rttMs: roundTrip !== undefined ? Math.round(roundTrip * 1000) : undefined,
  };
}

function candidateInfo(value: any): DirectCandidateInfo | undefined {
  if (!value || typeof value.address !== "string" || typeof value.port !== "number") return undefined;
  return {
    address: value.address,
    port: value.port,
    protocol: typeof value.protocol === "string" && value.protocol ? value.protocol : "udp",
    type: typeof value.candidateType === "string" && value.candidateType ? value.candidateType : "unknown",
    networkType: typeof value.networkType === "string" && value.networkType ? value.networkType : undefined,
    server: typeof value.url === "string" && value.url ? value.url : undefined,
  };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const transports = new Map<string, Transport>();
const listeners = new Set<(deviceId: string, state: DirectTransportState) => void>();
const eventListeners = new Set<(deviceId: string, envelope: DirectEnvelope) => void>();
const activityListeners = new Set<(deviceId: string) => void>();
function get(deviceId: string) {
  let transport = transports.get(deviceId);
  if (!transport) {
    transport = new Transport(deviceId, () => {
      listeners.forEach((listener) => listener(deviceId, transport!.state));
    });
    transports.set(deviceId, transport);
  }
  return transport;
}

function emitEvent(deviceId: string, envelope: DirectEnvelope) {
  eventListeners.forEach((listener) => listener(deviceId, envelope));
}

function emitActivity(deviceId: string) {
  activityListeners.forEach((listener) => listener(deviceId));
}

export function warmDirectTransport(deviceId: string) {
  void get(deviceId).warm();
}

export function directTransportState(deviceId: string) {
  return transports.get(deviceId)?.state ?? "closed";
}

// directTransportLastCloseReason 返回最近一次关闭原因，用于确认 ping 超时、
// 队列溢出等静默失效。
export function directTransportLastCloseReason(deviceId: string): string | undefined {
  return transports.get(deviceId)?.closeReason();
}

// directConnectionInfo 读取设备直连通道的状态快照。没有通道实例时返回一个
// closed 快照，面板据此展示“未建立”或“已断开”。
export async function directConnectionInfo(deviceId: string): Promise<DirectConnectionInfo> {
  const transport = transports.get(deviceId);
  if (!transport) return { state: "closed", level: "readOnly", stunServers: [] };
  return transport.info();
}

export function subscribeDirectTransport(listener: (deviceId: string, state: DirectTransportState) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeDirectEvents(listener: (deviceId: string, envelope: DirectEnvelope) => void) {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}
type DirectEventOptions = { onOpen: () => void; onEvent: (data: string) => void; onUnavailable: () => void; onActivity: () => void };
type DirectEventSubscription = { listeners: Set<DirectEventOptions>; subscriptionId?: string; /** 事件流所属的后端。 */ target: DirectTarget; /** 首次订阅时携带的增量基线查询串。 */ query: string; retry?: ReturnType<typeof setTimeout>; ping?: ReturnType<typeof setInterval>; retryDelay: number; stopped: boolean; cleanup: Array<() => void> };
// 事件订阅按（设备, target）索引：同一设备上 Pi 与 OpenCode 的事件流
// 互相独立，共享一个订阅会导致帧投递到错误的后端消费者（ADR-0098）。
const eventSubscriptions = new Map<string, DirectEventSubscription>();
let nextSubscriptionID = 1;

function startDirectEventSubscription(deviceId: string, subscription: DirectEventSubscription) {
  if (subscription.stopped || subscription.subscriptionId || directTransportState(deviceId) === "unavailable") return;
  const transport = get(deviceId);
  if (transport.state !== "ready") { void transport.warm(); return; }
  const subscriptionId = `event_${nextSubscriptionID++}`;
  void transport.subscribe(subscriptionId, subscription.target, subscription.query).then((ack) => {
    if (subscription.stopped) { transport.unsubscribe(subscriptionId); return; }
    if (ack.type !== "subscribe" || !ack.ok || ack.subscriptionId !== subscriptionId) throw new DirectTransportUnavailableError("direct event subscription failed");
    subscription.subscriptionId = subscriptionId;
    subscription.retryDelay = 1_000;
    subscription.ping = setInterval(() => transport.ping(), PING_INTERVAL_MS);
    subscription.listeners.forEach((listener) => listener.onOpen());
  }).catch(() => {
    if (!subscription.stopped) scheduleDirectEventRetry(deviceId, subscription);
  });
}
function scheduleDirectEventRetry(deviceId: string, subscription: DirectEventSubscription) {
  if (subscription.stopped || subscription.retry || directTransportState(deviceId) === "unavailable") {
    if (directTransportState(deviceId) === "unavailable") subscription.listeners.forEach((listener) => listener.onUnavailable());
    return;
  }
  subscription.subscriptionId = undefined; clearInterval(subscription.ping);
  subscription.listeners.forEach((listener) => listener.onUnavailable());
  const delay = subscription.retryDelay;
  subscription.retryDelay = Math.min(subscription.retryDelay * 2, EVENT_RETRY_MAX_MS);
  subscription.retry = setTimeout(() => { subscription.retry = undefined; startDirectEventSubscription(deviceId, subscription); }, delay);
}
// 每个（设备, target）只有一个事件订阅，因此首次订阅确定该订阅的后端。
// 不同 target 各自维护订阅与重试，互不影响。
export function subscribeDirectEventStream(deviceId: string, options: DirectEventOptions, target: DirectTarget = "pi", query = "") {
  const subscriptionKey = `${deviceId}\u0000${target}`;
  let subscription = eventSubscriptions.get(subscriptionKey);
  if (!subscription) {
    subscription = { listeners: new Set(), target, query, retryDelay: 1_000, stopped: false, cleanup: [] };
    eventSubscriptions.set(subscriptionKey, subscription);
    subscription.cleanup.push(subscribeDirectTransport((id, state) => {
      if (id !== deviceId || subscription!.stopped) return;
      if (state === "ready") startDirectEventSubscription(deviceId, subscription!);
      if (state === "closed") scheduleDirectEventRetry(deviceId, subscription!);
      if (state === "unavailable") subscription!.listeners.forEach((listener) => listener.onUnavailable());
    }));
    subscription.cleanup.push(subscribeDirectEvents((id, envelope) => {
      if (id !== deviceId || !subscription!.subscriptionId || envelope.subscriptionId !== subscription!.subscriptionId) return;
       const cursor = eventCursor(envelope.headers);
       subscription!.listeners.forEach((listener) => listener.onEvent(JSON.stringify({ event: envelope.event ?? "", projectId: envelope.projectId ?? "", projectPath: envelope.projectPath ?? "", body: envelope.body ?? null, ...(cursor === undefined ? {} : cursor) })));
    }));
    // Incoming direct frames count as liveness for every event consumer.
    const removeActivity = (id: string) => { if (id === deviceId) subscription!.listeners.forEach((listener) => listener.onActivity()); };
    activityListeners.add(removeActivity); subscription.cleanup.push(() => activityListeners.delete(removeActivity));
  }
  subscription.listeners.add(options);
  if (directTransportState(deviceId) === "unavailable") options.onUnavailable();
  else startDirectEventSubscription(deviceId, subscription);
  return () => {
    subscription!.listeners.delete(options);
    if (subscription!.listeners.size) return;
    subscription!.stopped = true; clearTimeout(subscription!.retry); clearInterval(subscription!.ping);
    if (subscription!.subscriptionId) get(deviceId).unsubscribe(subscription!.subscriptionId);
    subscription!.cleanup.forEach((cleanup) => cleanup()); eventSubscriptions.delete(subscriptionKey);
  };
}
export async function tryDirectPi(deviceId: string, payload: DirectPayload, signal?: AbortSignal): Promise<DirectEnvelope | null> {
  const transport = get(deviceId);
  if (!isEligibleDirectRequest("pi", payload, transport.level)) return null;
  if (transport.state !== "ready") return null;
  return transport.request("pi", payload, signal);
}

export function closeDirectTransport(deviceId: string) { const transport = transports.get(deviceId); if (transport) { transport.close(); transports.delete(deviceId); } }
export function closeAllDirectTransports() { for (const id of [...transports.keys()]) closeDirectTransport(id); }

export function directTransportLevel(deviceId: string): DirectLevel { return transports.get(deviceId)?.level ?? "readOnly"; }


// Pi 直连操作集合。Agent 会再校验一次，这里是本地预筛。
const PI_DIRECT_READ_OPERATIONS = new Set(["chat.history", "model.list", "approval.list", "approval.history"]);
const PI_DIRECT_WRITE_OPERATIONS = new Set(["chat.prompt", "chat.cancel", "model.set", "approval.respond", "approval.clear"]);

// isEligibleDirectRequest 判断一条请求能否走直连。只读租约只放行读操作。
export function isEligibleDirectRequest(target: DirectTarget, payload: DirectPayload, level: DirectLevel): boolean {
  return target === "pi" && isEligibleDirectPiRequest(payload, level);
}

// isEligibleDirectPiRequest 校验直连 Pi 命令的形状：操作必须在直连允许集内，
// 必须带 cwd、nativeId 和项目 id，projectPath 必须与 cwd 一致（Agent 的 scope
// 校验会再做一次）。
function isEligibleDirectPiRequest(payload: DirectPayload, level: DirectLevel): boolean {
  if (payload.method !== "POST" || payload.path !== "/cm/coding-agent") return false;
  if (typeof payload.projectID !== "string" || payload.projectID === "") return false;
  const cmd = payload.body as { operation?: unknown; cwd?: unknown; nativeId?: unknown } | undefined;
  if (!cmd || typeof cmd.operation !== "string") return false;
  if (!PI_DIRECT_READ_OPERATIONS.has(cmd.operation) && !(level !== "readOnly" && PI_DIRECT_WRITE_OPERATIONS.has(cmd.operation))) return false;
  if (typeof cmd.cwd !== "string" || cmd.cwd === "" || payload.projectPath !== cmd.cwd) return false;
  if (typeof cmd.nativeId !== "string" || cmd.nativeId === "" || cmd.nativeId.length > 256) return false;
  return true;
}
