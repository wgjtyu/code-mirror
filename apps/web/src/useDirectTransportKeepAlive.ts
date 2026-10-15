import { useEffect } from "react";
import { directTransportState, warmDirectTransport } from "./directTransport";

// 「浏览器 ↔ 设备」直连通道跟随设备选择，而不是跟随会话视图。会话切换、后端
// 切换和事件流启停都不会关闭连接（ADR-0094）。
//
// 这里按设备维护连接：就绪时按固定间隔观察，断开后退避重连。退避有上限，不会在
// Cloud 关闭直连或网络中断时形成重连风暴。
//
// OpenCode 会话视图打开时，直连事件订阅自己也会带退避地重建连接；这个观察间隔
// 比它更长，所以两边不会叠加成更密的尝试。
const WATCH_INTERVAL_MS = 30_000;
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];

export function useDirectTransportKeepAlive(deviceId: string | undefined, enabled: boolean) {
  useEffect(() => {
    if (!enabled || !deviceId) return;
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = () => {
      if (cancelled) return;
      const state = directTransportState(deviceId);
      // "unavailable" 表示 Cloud 关闭了直连（例如后台清空了 STUN 列表），
      // 重试没有意义。下一次设备切换或页面刷新会重新读取配置。
      if (state === "unavailable") return;
      if (state === "ready" || state === "warming") {
        attempt = 0;
        timer = setTimeout(tick, WATCH_INTERVAL_MS);
        return;
      }
      attempt += 1;
      warmDirectTransport(deviceId);
      timer = setTimeout(tick, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1]);
    };

    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [deviceId, enabled]);
}
