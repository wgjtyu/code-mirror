import { logFrontend, piEventsURL } from "./api";
import { clientID } from "./clientIdentity";
import { directTransportLastCloseReason, directTransportState, subscribeDirectEventStream } from "./directTransport";
import { useWebStore } from "./store";

// Pi 事件源模块（ADR-0098）。
//
// 优先使用直连数据面：Agent 把 Pi runtime 的原始事件经 STUN 隧道送到浏览器。
// 直连不可用时回退到 Cloud 中继的 SSE。两种来源对调用方是同一种输入：
// onOpen 表示来源（重新）就绪、需要重置游标并刷新快照；onChat/onApproval
// 携带与中继 SSE 相同的 {body: ...} 载荷。
//
// 直连事件的 sessionId 是原生值，必须先用路由表翻译成公开的 pis_ id，
// 再交给调用方解析。

export type PiSessionEventHandlers = {
  /** 来源就绪或切换完成：调用方必须重置游标并刷新快照。 */
  onOpen: () => void;
  /** 形如 {"body": PiChatEvent} 的 JSON 字符串，sessionId 已翻译为公开 id。 */
  onChat: (data: string) => void;
  /** 形如 {"body": PiApprovalEvent} 的 JSON 字符串，sessionId 已翻译为公开 id。 */
  onApproval: (data: string) => void;
  /** 事件流中断。调用方应进入重连状态；来源恢复后会再次触发 onOpen。 */
  onError: () => void;
};

type PiDirectFrame = {
  event?: unknown;
  projectPath?: unknown;
  body?: unknown;
};

// canonicalPiSessionId 用设备 id、原生会话 id 和可选 cwd 反查公开会话 id。
// 路由表命中多条时返回 null：宁可继续走中继，也不能把事件投给错误的会话。
export function canonicalPiSessionId(deviceId: string, nativeId: string, cwd: string): string | null {
  if (!deviceId || !nativeId) return null;
  const table = useWebStore.getState().piRoutingBySessionKey;
  let match: string | null = null;
  for (const [key, entry] of Object.entries(table)) {
    if (!key.startsWith(`${deviceId}:`)) continue;
    if (entry.nativeId !== nativeId) continue;
    if (cwd && entry.directory !== cwd) continue;
    if (match) return null;
    match = key.slice(deviceId.length + 1);
  }
  return match;
}

type PiDirectTranslated = { event: "pi" | "pi-approval"; data: string } | { reset: true };

// parsePiDirectFrame 只做形状解析。返回 null 表示不是可投递的事件帧。
function parsePiDirectFrame(raw: string): { event: "pi" | "pi-approval"; body: Record<string, unknown>; nativeId: string; cwd: string } | { reset: true } | null {
  let frame: PiDirectFrame;
  try {
    frame = JSON.parse(raw) as PiDirectFrame;
  } catch {
    return null;
  }
  if (frame.event === "pi.reset") return { reset: true };
  if (frame.event !== "pi" && frame.event !== "pi-approval") return null;
  if (!frame.body || typeof frame.body !== "object" || Array.isArray(frame.body)) return null;
  const body = frame.body as Record<string, unknown>;
  const nativeId = typeof body.sessionId === "string" ? body.sessionId : "";
  if (!nativeId) return null;
  return {
    event: frame.event,
    body,
    nativeId,
    cwd: typeof frame.projectPath === "string" ? frame.projectPath : "",
  };
}

// translatePiFrame 把已解析的帧重建为公开载荷。canonicalId 由调用方决定。
function translatePiFrame(event: "pi" | "pi-approval", body: Record<string, unknown>, canonicalId: string): PiDirectTranslated {
  if (event === "pi") {
    // 中继会把事件体里的 cwd 清空；直连保持同样的公开形状。
    const { cwd: _cwd, ...rest } = body;
    return { event: "pi", data: JSON.stringify({ body: { ...rest, sessionId: canonicalId } }) };
  }
  // 审批事件的字段是精确集合：重建时不能带 cwd 等额外键。
  const approvals = Array.isArray(body.approvals)
    ? body.approvals.map((approval) => {
        if (!approval || typeof approval !== "object" || Array.isArray(approval)) return approval;
        return { ...(approval as Record<string, unknown>), sessionId: canonicalId };
      })
    : body.approvals;
  return {
    event: "pi-approval",
    data: JSON.stringify({
      body: { type: body.type, sessionId: canonicalId, epoch: body.epoch, sequence: body.sequence, approvals },
    }),
  };
}

// translatePiDirectEvent 把一条直连原始帧翻译成与中继相同的载荷。
// 返回 {reset} 表示 Pi runtime 重启；返回 null 表示该帧与当前会话无关。
export function translatePiDirectEvent(deviceId: string, raw: string): PiDirectTranslated | null {
  const frame = parsePiDirectFrame(raw);
  if (!frame) return null;
  if ("reset" in frame) return { reset: true };
  const canonicalId = canonicalPiSessionId(deviceId, frame.nativeId, frame.cwd);
  if (!canonicalId) return null;
  return translatePiFrame(frame.event, frame.body, canonicalId);
}

// translatePiDirectEventForSession 是订阅范围的兜底翻译。直连帧的 projectPath 与
// 路由表目录可能只是字符串不同（软链接、尾斜杠、外部轮询写入的 cwd），路由表也可
// 能为同一原生会话保留多条记录；这两种情况都会让 canonicalPiSessionId 返回 null。
// 订阅本身已经限定设备与会话，因此只要原生会话 id 命中订阅路由就投递，避免把本
// 会话的正文静默丢弃。其他会话的帧仍然返回 null。
export function translatePiDirectEventForSession(deviceId: string, sessionId: string, raw: string): PiDirectTranslated | null {
  const frame = parsePiDirectFrame(raw);
  if (!frame || "reset" in frame) return null;
  const routing = useWebStore.getState().piRoutingBySessionKey[`${deviceId}:${sessionId}`];
  if (!routing || routing.nativeId !== frame.nativeId) return null;
  return translatePiFrame(frame.event, frame.body, sessionId);
}

export type PiSubscriptionBaseline = {
  relay?: { sessionId: string; messageId: string };
  direct?: { sessionId: string; cwd: string; messageId: string };
};

// subscribePiSessionEvents 为一个 Pi 会话建立事件流。返回的函数取消订阅。
// 基线让 bridge 的首个增量从本地已有消息之后开始；之后按事件增量合并。
export function subscribePiSessionEvents(
  deviceId: string,
  sessionId: string,
  handlers: PiSessionEventHandlers,
  baseline?: PiSubscriptionBaseline,
): () => void {
  let closed = false;
  let source: "relay" | "direct" = "relay";
  let relay: EventSource | undefined;
  let unsubscribeDirect: (() => void) | undefined;
  let directOpen = false;
  // logSource 记录当前事件来源与切换原因，用来确认直连是否真的在工作。
  const logSource = (next: "relay" | "direct", reason: string) => {
    void logFrontend("info", "frontend pi stream source", {
      deviceId,
      sessionId,
      source: next,
      reason,
      directState: directTransportState(deviceId),
      directCloseReason: directTransportLastCloseReason(deviceId),
    });
  };
  // 直连帧翻译失败会被静默丢弃。限速记录丢弃原因，避免中继关闭后正文断流却
  // 没有任何证据。
  let lastDirectDropLog = 0;
  const logDirectDrop = (raw: string) => {
    const now = Date.now();
    if (now - lastDirectDropLog < 10_000) return;
    lastDirectDropLog = now;
    let nativeId = "";
    let cwd = "";
    try {
      const frame = JSON.parse(raw) as { projectPath?: unknown; body?: { sessionId?: unknown } };
      nativeId = typeof frame.body?.sessionId === "string" ? frame.body.sessionId : "";
      cwd = typeof frame.projectPath === "string" ? frame.projectPath : "";
    } catch {
      // 无法解析的帧也按丢弃记录。
    }
    const routing = useWebStore.getState().piRoutingBySessionKey[`${deviceId}:${sessionId}`];
    void logFrontend("warn", "frontend pi direct frame dropped", {
      deviceId,
      sessionId,
      nativeId,
      routingNativeId: routing?.nativeId || "",
      nativeMatches: Boolean(routing && nativeId === routing.nativeId),
      cwdMatches: Boolean(routing && cwd === routing.directory),
    });
  };

  const closeRelay = () => {
    relay?.close();
    relay = undefined;
  };

  const startRelay = () => {
    if (closed || relay) return;
    const next = new EventSource(piEventsURL(deviceId, sessionId, baseline?.relay, clientID()), { withCredentials: true });
    relay = next;
    next.addEventListener("connected", () => {
      if (closed || relay !== next) return;
      if (source === "relay") logSource("relay", "connected");
      handlers.onOpen();
    });
    next.addEventListener("pi", (event) => {
      if (closed || relay !== next || !(event instanceof MessageEvent)) return;
      handlers.onChat(String(event.data));
    });
    next.addEventListener("pi-approval", (event) => {
      if (closed || relay !== next || !(event instanceof MessageEvent)) return;
      handlers.onApproval(String(event.data));
    });
    next.onerror = () => {
      if (closed || relay !== next) return;
      handlers.onError();
    };
  };

  const maybeTakeOver = () => {
    if (closed || !directOpen || source === "direct") return false;
    if (!useWebStore.getState().piRoutingBySessionKey[`${deviceId}:${sessionId}`]) return false;
    source = "direct";
    closeRelay();
    logSource("direct", "took_over");
    handlers.onOpen();
    return true;
  };

  const startDirect = () => {
    if (closed || unsubscribeDirect) return;
    unsubscribeDirect = subscribeDirectEventStream(deviceId, {
      onOpen: () => {
        if (closed) return;
        directOpen = true;
        // 路由信息已就绪时立刻接管中继；否则等第一条可翻译的事件。
        maybeTakeOver();
      },
      onEvent: (data) => {
        if (closed) return;
        // 先按路由表严格反查；反查失败时用订阅范围兜底，避免关闭中继后正文断流。
        const translated = translatePiDirectEvent(deviceId, data)
          ?? translatePiDirectEventForSession(deviceId, sessionId, data);
        if (!translated) {
          logDirectDrop(data);
          return;
        }
        if ("reset" in translated) {
          // Pi runtime 重启：让调用方修复，并重建直接订阅以获得新的游标边界。
          handlers.onError();
          restartDirect();
          return;
        }
        maybeTakeOver();
        if (translated.event === "pi") handlers.onChat(translated.data);
        else handlers.onApproval(translated.data);
      },
      onUnavailable: () => {
        directOpen = false;
        if (closed || source !== "direct") return;
        source = "relay";
        logSource("relay", "direct_unavailable");
        handlers.onError();
        startRelay();
      },
      onActivity: () => {},
    }, "pi", baseline?.direct
      ? new URLSearchParams({
          baselineSessionId: baseline.direct.sessionId,
          baselineCwd: baseline.direct.cwd,
          baselineMessageId: baseline.direct.messageId,
        }).toString()
      : "");
  };

  function restartDirect() {
    unsubscribeDirect?.();
    unsubscribeDirect = undefined;
    directOpen = false;
    startDirect();
  }

  const device = useWebStore.getState().devices.find((entry) => entry.id === deviceId);
  // 中继是初始来源，保证 WebRTC 建立期间没有事件缺口；直连订阅同时建立，
  // 就绪后接管。设备已撤销时不建立直连订阅。
  startRelay();
  if (device && !device.revoked) startDirect();

  return () => {
    closed = true;
    closeRelay();
    unsubscribeDirect?.();
    unsubscribeDirect = undefined;
  };
}
