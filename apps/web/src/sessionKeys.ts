export function sessionKey(deviceId: string, sessionId: string) {
  return `${deviceId}:${sessionId}`;
}
