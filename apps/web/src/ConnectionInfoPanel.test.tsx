import { act, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionInfoPanel } from "./ConnectionInfoPanel";
import type { DirectConnectionInfo } from "./directTransport";

const infoMock = vi.fn(async (_deviceId: string): Promise<DirectConnectionInfo> => ({ state: "closed", level: "readOnly", stunServers: [] }));
let stateListener: ((deviceId: string, state: string) => void) | undefined;

vi.mock("./directTransport", () => ({
  directConnectionInfo: (deviceId: string) => infoMock(deviceId),
  subscribeDirectTransport: (listener: (deviceId: string, state: string) => void) => {
    stateListener = listener;
    return () => {
      stateListener = undefined;
    };
  },
}));

function renderPanel(overrides: { deviceId?: string; deviceName?: string; deviceOnline?: boolean } = {}) {
  return render(
    <MantineProvider>
      <ConnectionInfoPanel
        deviceId={overrides.deviceId ?? "dev_1"}
        deviceName={overrides.deviceName ?? "Studio Mac"}
        deviceOnline={overrides.deviceOnline ?? true}
      />
    </MantineProvider>,
  );
}

afterEach(() => {
  infoMock.mockReset();
  infoMock.mockResolvedValue({ state: "closed", level: "readOnly", stunServers: [] });
  stateListener = undefined;
  vi.restoreAllMocks();
});

describe("ConnectionInfoPanel", () => {
  it("reports the relay path when no direct channel exists", async () => {
    renderPanel();
    expect(await screen.findByText("Relay via Cloud")).toBeInTheDocument();
    expect(screen.getByTestId("connection-relay")).toBeInTheDocument();
    expect(screen.getByText("Studio Mac")).toBeInTheDocument();
    expect(screen.getByText("online")).toBeInTheDocument();
  });

  it("shows the last close reason after a dropped direct channel", async () => {
    infoMock.mockResolvedValue({ state: "closed", level: "readOnly", stunServers: [], lastCloseReason: "renew_failed", lastCloseAt: Date.now() });
    renderPanel();
    const hint = await screen.findByTestId("connection-last-close");
    expect(hint).toHaveTextContent("renew_failed");
  });

  it("shows candidate addresses, latency and traffic for a direct channel", async () => {
    const expiresAt = Date.now() + 30 * 60_000;
    infoMock.mockResolvedValue({
      state: "ready",
      level: "writable",
      leaseId: "lease_abc",
      expiresAt,
      stunServers: ["stun:stun.example.test"],
      local: { address: "192.168.0.26", port: 51827, protocol: "udp", type: "host", networkType: "wifi" },
      remote: { address: "61.241.15.146", port: 53657, protocol: "udp", type: "srflx", server: "stun:stun.example.test" },
      rttMs: 12,
      bytesSent: 2048,
      bytesReceived: 3 * 1024 * 1024,
    });
    renderPanel();

    expect(await screen.findByText("Direct (P2P)")).toBeInTheDocument();
    expect(screen.getByText("192.168.0.26:51827 (udp · host · wifi)")).toBeInTheDocument();
    expect(screen.getByText("61.241.15.146:53657 (udp · srflx)")).toBeInTheDocument();
    expect(screen.getByText("via stun:stun.example.test")).toBeInTheDocument();
    expect(screen.getByText("12 ms")).toBeInTheDocument();
    expect(screen.getByText("sent 2.0 KB / received 3.0 MB")).toBeInTheDocument();
    expect(screen.getByText(/^read and write · until /)).toBeInTheDocument();
    expect(screen.getByText("lease_abc")).toBeInTheDocument();
    expect(screen.queryByTestId("connection-readonly-hint")).not.toBeInTheDocument();
  });

  it("marks a read-only lease and hides direct details when unavailable", async () => {
    infoMock.mockResolvedValue({
      state: "ready",
      level: "readOnly",
      stunServers: [],
      local: { address: "10.0.0.2", port: 41000, protocol: "udp", type: "host" },
      remote: { address: "10.0.0.9", port: 42000, protocol: "udp", type: "host" },
    });
    renderPanel();
    expect(await screen.findByTestId("connection-readonly-hint")).toBeInTheDocument();

    infoMock.mockResolvedValue({ state: "unavailable", level: "readOnly", stunServers: [] });
    await act(async () => {
      stateListener?.("dev_1", "unavailable");
    });
    await waitFor(() => expect(screen.getByText("Direct unavailable")).toBeInTheDocument());
    expect(screen.getByTestId("connection-relay")).toBeInTheDocument();
  });

  it("refreshes when the transport state changes", async () => {
    renderPanel();
    await screen.findByText("Relay via Cloud");
    expect(infoMock).toHaveBeenCalledTimes(1);

    infoMock.mockResolvedValue({ state: "warming", level: "readOnly", stunServers: [] });
    await act(async () => {
      stateListener?.("dev_1", "warming");
    });
    await waitFor(() => expect(screen.getByText("Connecting (direct)")).toBeInTheDocument());
    expect(infoMock).toHaveBeenCalledTimes(2);
  });

  it("does not probe a device when none is selected", async () => {
    renderPanel({ deviceId: "", deviceName: "" });
    expect(await screen.findByText("none selected")).toBeInTheDocument();
    expect(infoMock).not.toHaveBeenCalled();
  });
});
