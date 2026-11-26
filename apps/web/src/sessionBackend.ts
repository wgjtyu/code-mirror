// 会话后端展示元数据。未知后端保留原始 id，不做猜测（ADR-0163）。
export type SessionBackend = "pi" | "agy";
// 未来后端以字符串加入；已知后端只用于默认展示与创建入口。
export type KnownSessionBackend = SessionBackend;

export function normalizeSessionBackend(backend?: string): string {
  const value = (backend || "pi").trim().toLowerCase();
  return value || "pi";
}

export function sessionBackendLabel(backend?: string): string {
  const value = normalizeSessionBackend(backend);
  if (value === "pi") return "Pi";
  if (value === "agy") return "Antigravity";
  return value;
}

export function sessionBackendColor(backend?: string): string {
  const value = normalizeSessionBackend(backend);
  if (value === "pi") return "blue";
  if (value === "agy") return "teal";
  return "gray";
}
