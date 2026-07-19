export function safeURLHost(value: string): string {
  try {
    return value ? new URL(value).host : "";
  } catch {
    return value;
  }
}

export type DeviceCredentialFields = {
  cloudUrl: string;
  deviceId: string;
  deviceToken: string;
};

const CREDENTIAL_FIELDS: (keyof DeviceCredentialFields)[] = ["cloudUrl", "deviceId", "deviceToken"];

export function isClearingDeviceCredential(loaded: DeviceCredentialFields, next: DeviceCredentialFields): boolean {
  return CREDENTIAL_FIELDS.some((field) => Boolean(loaded[field]?.trim()) && !next[field]?.trim());
}

export const CLEAR_CREDENTIAL_CONFIRM_MESSAGE =
  "You are clearing one or more device credentials (Cloud URL, Device ID, Device Token). Clearing any device credential disconnects this Agent and stops the tunnel.\n\nProceed with Save & Restart Tunnel?";
