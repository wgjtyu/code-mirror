export type Device = {
  id: string;
  name: string;
  revoked: boolean;
  online: boolean;
  createdAt: string;
};

export type Session = {
  id: string;
  title?: string;
  updatedAt?: string;
  cost?: number;
  tokens?: TokenUsage;
  model?: { id?: string; providerID?: string; variant?: string };
};

export type TokenUsage = {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
};

export type ModelLimit = {
  name?: string;
  context?: number;
  output?: number;
};

export type ModelLimits = Record<string, ModelLimit>;

export type CurrentUser = {
  id: string;
  username: string;
  role: string;
  createdAt?: string;
  updatedAt?: string;
};

export type MessageBundle = {
  info: { id: string; role?: string; time?: number };
  parts: Array<Record<string, unknown>>;
};

export async function login(username: string, password: string) {
  return request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export async function me() {
  return request<CurrentUser>("/api/me");
}

export async function changePassword(currentPassword: string, newPassword: string) {
  return request<{ ok: boolean }>("/api/auth/change-password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export async function logout() {
  return request<{ ok: boolean }>("/api/auth/logout", {
    method: "POST",
  });
}

export async function listDevices() {
  return request<{ devices: Device[] }>("/api/devices");
}

export async function registerDevice(name: string) {
  return request<{ device: Device; token: string }>("/api/devices", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export async function opencode<T>(deviceId: string, payload: {
  method: string;
  path: string;
  query?: string;
  projectPath?: string;
  body?: unknown;
}) {
  const response = await request<{ ok: boolean; status: number; body: T; error?: string }>(`/api/devices/${deviceId}/opencode`, {
    method: "POST",
    body: JSON.stringify({
      ...payload,
      body: payload.body === undefined ? undefined : payload.body,
    }),
  });

  if (!response.ok) {
    throw new Error(response.error || `opencode returned ${response.status}`);
  }
  return response.body;
}

export function opencodeEventsURL(deviceId: string, projectPath: string) {
  const query = new URLSearchParams();
  if (projectPath) query.set("projectPath", projectPath);
  return `/api/devices/${deviceId}/opencode/events?${query.toString()}`;
}

export async function logFrontend(level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) {
  return request<{ ok: boolean }>("/api/log/frontend", {
    method: "POST",
    body: JSON.stringify({ level, message, extra }),
  }).catch(() => undefined);
}

async function request<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...init.headers,
    },
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `request failed: ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}
