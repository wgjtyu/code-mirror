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
// Pi 会话 id 就是原生 SDK id（ADR-0131），直连事件只需确认它属于当前订阅
// 的会话，再交给调用方解析。

export type PiSessionEventHandlers = {
  /** 来源就绪或切换完成：调用方必须重置游标并刷新快照。 */
  onOpen: () => void;
  /** 形如 {"body": PiChatEvent} 的 JSON 字符串。 */
  onChat: (data: string) => void;
  /** 形如 {"body": PiApprovalEvent} 的 JSON 字符串。 */
  onApproval: (data: string) => void;
  /** 事件流中断。调用方应进入重连状态；来源恢复后会再次触发 onOpen。 */
  onError: () => void;
};

type PiDirectFrame = {
  event?: unknown;
  projectPath?: unknown;
  body?: unknown;
};

type PiDirectTranslated = { event: "pi" | "pi-approval"; data: string };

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

// translatePiFrame 把已解析的帧重建为中继形状：去掉 cwd，保留会话 id。
function translatePiFrame(event: "pi" | "pi-approval", body: Record<string, unknown>, sessionId: string): PiDirectTranslated {
  if (event === "pi") {
    // 中继会把事件体里的 cwd 清空；直连保持同样的公开形状。
    const { cwd: _cwd, ...rest } = body;
    return { event: "pi", data: JSON.stringify({ body: { ...rest, sessionId } }) };
  }
  // 审批事件的字段是精确集合：重建时不能带 cwd 等额外键。
  const approvals = Array.isArray(body.approvals)
    ? body.approvals.map((approval) => {
        if (!approval || typeof approval !== "object" || Array.isArray(approval)) return approval;
        return { ...(approval as Record<string, unknown>), sessionId };
      })
    : body.approvals;
  return {
    event: "pi-approval",
    data: JSON.stringify({
      body: { type: body.type, sessionId, epoch: body.epoch, sequence: body.sequence, approvals },
    }),
  };
}

// translatePiDirectEventForSession 把一条直连原始帧翻译成中继载荷。设备级直连
// 订阅会收到所有会话的帧，因此只投递 sessionId 等于当前订阅的帧。
export function translatePiDirectEventForSession(sessionId: string, raw: string): PiDirectTranslated | null {
  const frame = parsePiDirectFrame(raw);
  if (!frame || "reset" in frame) return null;
  if (frame.nativeId !== sessionId) return null;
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
  options: { direct?: boolean } = {},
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
    // 设备级直连流包含其他会话的帧。它们被过滤是正常行为，只有本会话的帧
    // 翻译失败才值得告警。
    if (nativeId !== sessionId) return;
    void logFrontend("warn", "frontend pi direct frame dropped", {
      deviceId,
      sessionId,
      nativeId,
      cwd,
      sessionMatches: true,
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
    source = "direct";
    closeRelay();
    logSource("direct", "took_over");
    handlers.onOpen();
    return true;
  };

  const startDirect = () => {
    if (closed || unsubscribeDirect) return;
    if (options.direct === false) return;
    unsubscribeDirect = subscribeDirectEventStream(deviceId, {
      onOpen: () => {
        if (closed) return;
        directOpen = true;
        // 路由信息已就绪时立刻接管中继；否则等第一条可翻译的事件。
        maybeTakeOver();
      },
      onEvent: (data) => {
        if (closed) return;
        // 设备级直连流包含其他会话的帧；只投递当前订阅的会话。
        const frame = parsePiDirectFrame(data);
        if (frame && "reset" in frame) {
          if (source === "direct") {
            source = "relay";
            startRelay();
          }
          handlers.onError();
          restartDirect();
          return;
        }
        if (!frame || frame.nativeId !== sessionId) {
          logDirectDrop(data);
          return;
        }
        const translated = translatePiFrame(frame.event, frame.body, sessionId);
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
