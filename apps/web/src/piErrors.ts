// Pi sidecar 失败时返回固定的 snake_case 错误码。直连不经过 Cloud 的错误映射，
// 这里把固定错误码转成可读文本；旧 Agent 的普通文本保持原样。
export function readablePiSidecarError(error: unknown): string | null {
  if (typeof error !== 'string' || !/^[a-z][a-z0-9_]{1,63}$/.test(error)) return null;
  return error.replace(/_/g, ' ');
}
