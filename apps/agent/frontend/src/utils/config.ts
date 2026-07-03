export function safeURLHost(value: string): string {
  try {
    return value ? new URL(value).host : "";
  } catch {
    return value;
  }
}
