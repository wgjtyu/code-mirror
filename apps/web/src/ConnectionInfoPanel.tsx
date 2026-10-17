import { useEffect, useState } from "react";
import { Badge, Code, Group, Stack, Text, Title } from "@mantine/core";
import { directConnectionInfo, subscribeDirectTransport, type DirectConnectionInfo } from "./directTransport";
import { formatBytes } from "./formatBytes";
import { formatLocalTime } from "./timeUtils";

// REFRESH_INTERVAL_MS 是面板打开时的刷新间隔。getStats 很轻，但没必要每秒读。
const REFRESH_INTERVAL_MS = 2_000;

const EMPTY_INFO: DirectConnectionInfo = { state: "closed", level: "readOnly", stunServers: [] };

// ConnectionInfoPanel 展示当前浏览器到选中设备的通道：直连还是中继。直连时额外
// 展示 ICE 选中的候选对、对端地址、往返延迟和流量（ADR-0094）。
export function ConnectionInfoPanel({ deviceId, deviceName, deviceOnline }: {
  deviceId?: string;
  deviceName?: string;
  deviceOnline: boolean;
}) {
  const [info, setInfo] = useState<DirectConnectionInfo>(EMPTY_INFO);

  useEffect(() => {
    if (!deviceId) {
      setInfo(EMPTY_INFO);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      void directConnectionInfo(deviceId).then((next) => {
        if (!cancelled) setInfo(next);
      });
    };
    refresh();
    const unsubscribe = subscribeDirectTransport((id) => {
      if (id === deviceId) refresh();
    });
    const interval = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
      unsubscribe();
    };
  }, [deviceId]);

  const mode = modePresentation(info.state);
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Title order={3} size="h5">Connection</Title>
        <Group gap="xs">
          <Text size="sm" c="dimmed">Device</Text>
          <Code>{deviceName || "none selected"}</Code>
          {deviceId && <Badge color={deviceOnline ? "green" : "gray"} variant="light">{deviceOnline ? "online" : "offline"}</Badge>}
        </Group>
        <Group gap="xs">
          <Text size="sm" c="dimmed">Transport</Text>
          <Badge color={mode.color} variant="light">{mode.label}</Badge>
        </Group>
        {info.state === "ready" && info.level === "readOnly" && <Text size="xs" c="dimmed" data-testid="connection-readonly-hint">This connection is read-only. Writes fall back to Cloud relay.</Text>}
      </Stack>
      {info.state === "ready" ? directDetails(info) : relayDetails(info)}
    </Stack>
  );
}

function directDetails(info: DirectConnectionInfo) {
  return (
    <Stack gap="xs" data-testid="connection-direct">
      <Title order={3} size="h5">Direct channel</Title>
      {info.local && <AddressRow label="Local" candidate={info.local} />}
      {info.remote && <AddressRow label="Remote" candidate={info.remote} />}
      {info.rttMs !== undefined && (
        <Group gap="xs">
          <Text size="sm" c="dimmed">Round trip</Text>
          <Code>{info.rttMs} ms</Code>
        </Group>
      )}
      {(info.bytesSent !== undefined || info.bytesReceived !== undefined) && (
        <Group gap="xs">
          <Text size="sm" c="dimmed">Traffic</Text>
          <Code>sent {formatBytes(info.bytesSent ?? 0)} / received {formatBytes(info.bytesReceived ?? 0)}</Code>
        </Group>
      )}
      <Group gap="xs">
        <Text size="sm" c="dimmed">Lease</Text>
        <Code>{leaseLabel(info)}</Code>
      </Group>
      {info.leaseId && (
        <Group gap="xs">
          <Text size="sm" c="dimmed">Lease ID</Text>
          <Code>{info.leaseId}</Code>
        </Group>
      )}
      {info.stunServers.length > 0 && (
        <Stack gap={4}>
          <Text size="sm" c="dimmed">STUN servers</Text>
          {info.stunServers.map((url) => <Code key={url}>{url}</Code>)}
        </Stack>
      )}
    </Stack>
  );
}

function relayDetails(info: DirectConnectionInfo) {
  return (
    <Stack gap="xs" data-testid="connection-relay">
      <Title order={3} size="h5">Relay</Title>
      <Text size="sm" c="dimmed">
        Requests to this device go through the Cloud relay at <Code>{window.location.host}</Code>.
      </Text>
      <Text size="sm" c="dimmed">Direct transfer needs an established WebRTC channel. Symmetric NAT and blocked peer-to-peer paths have no fallback in this deployment.</Text>
      {info.lastCloseReason && (
        <Text size="xs" c="dimmed" data-testid="connection-last-close">
          Last direct channel closed: {info.lastCloseReason}
          {info.lastCloseAt ? ` (${formatLocalTime(info.lastCloseAt)})` : ""}
        </Text>
      )}
    </Stack>
  );
}

function AddressRow({ label, candidate }: { label: string; candidate: NonNullable<DirectConnectionInfo["local"]> }) {
  const details = [candidate.protocol, candidate.type, candidate.networkType].filter(Boolean).join(" · ");
  return (
    <Group gap="xs">
      <Text size="sm" c="dimmed">{label}</Text>
      <Code>{candidate.address}:{candidate.port} ({details})</Code>
      {candidate.server && <Text size="xs" c="dimmed">via {candidate.server}</Text>}
    </Group>
  );
}

function leaseLabel(info: DirectConnectionInfo) {
  const scope = info.level === "writable" ? "read and write" : "read only";
  if (!info.expiresAt) return scope;
  return `${scope} · until ${formatLocalTime(info.expiresAt)}`;
}

function modePresentation(state: DirectConnectionInfo["state"]): { label: string; color: string } {
  if (state === "ready") return { label: "Direct (P2P)", color: "green" };
  if (state === "warming") return { label: "Connecting (direct)", color: "blue" };
  if (state === "unavailable") return { label: "Direct unavailable", color: "gray" };
  return { label: "Relay via Cloud", color: "yellow" };
}
