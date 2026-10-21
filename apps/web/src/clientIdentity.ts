// 客户端身份（ADR-0117）。
//
// 浏览器生成一个稳定 id 并保存在 localStorage：同一浏览器 profile 的所有
// 标签页共用一个。Cloud 用它区分「哪个客户端最后连接」，并据此决定是否推送
// Web Push。
//
// 这个 id 只用于存在性判定，不构成任何鉴权凭据。

const CLIENT_ID_KEY = "code-mirror:client-id";
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

let fallbackClientID = "";

// generateClientID 生成一个随机 id。crypto.randomUUID 在所有目标浏览器都
// 可用；不可用时退回到随机串。
function generateClientID(): string {
  const cryptoRef = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoRef && typeof cryptoRef.randomUUID === "function") {
    return cryptoRef.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoRef && typeof cryptoRef.getRandomValues === "function") {
    cryptoRef.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

// clientID 返回当前浏览器的客户端 id。localStorage 不可用时（隐私模式等）
// 退回到会话内 id：同一会话内保持稳定，刷新页面后会变。
export function clientID(): string {
  if (typeof window === "undefined") return "";
  try {
    const stored = window.localStorage.getItem(CLIENT_ID_KEY);
    if (stored && CLIENT_ID_PATTERN.test(stored)) return stored;
    const generated = generateClientID();
    window.localStorage.setItem(CLIENT_ID_KEY, generated);
    return generated;
  } catch {
    if (!fallbackClientID) fallbackClientID = generateClientID();
    return fallbackClientID;
  }
}
