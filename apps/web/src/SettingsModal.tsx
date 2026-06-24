import { Badge, Button, Code, Group, Modal, Select, Slider, Stack, Switch, Text, Title } from "@mantine/core";
import { BrowserNotificationPermission } from "./useNotifications";
import { SendShortcut } from "./store";
import { buildInfo, formatBuildTime } from "./buildInfo";

export function SettingsModal({
  desktopNotificationsEnabled,
  notificationPermission,
  onClose,
  onRequestNotifications,
  onDesktopNotificationsChange,
  onSendShortcutChange,
  onSoundAlertVolumeChange,
  onSoundAlertsChange,
  onPreviewDoneSound,
  onPreviewInputSound,
  onPrintDebugChange,
  onPrintMarginChange,
  onToastNotificationsChange,
  opened,
  printDebugEnabled,
  printMarginMm,
  sendShortcut,
  soundAlertVolume,
  soundAlertsEnabled,
  toastNotificationsEnabled,
}: {
  desktopNotificationsEnabled: boolean;
  notificationPermission: BrowserNotificationPermission;
  onClose: () => void;
  onRequestNotifications: () => void;
  onDesktopNotificationsChange: (enabled: boolean) => void;
  onSendShortcutChange: (value: SendShortcut) => void;
  onSoundAlertVolumeChange: (volume: number) => void;
  onSoundAlertsChange: (enabled: boolean) => void;
  onPreviewDoneSound: () => void;
  onPreviewInputSound: () => void;
  onPrintDebugChange: (enabled: boolean) => void;
  onPrintMarginChange: (marginMm: number) => void;
  onToastNotificationsChange: (enabled: boolean) => void;
  opened: boolean;
  printDebugEnabled: boolean;
  printMarginMm: number;
  sendShortcut: SendShortcut;
  soundAlertVolume: number;
  soundAlertsEnabled: boolean;
  toastNotificationsEnabled: boolean;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title="Settings" centered>
      <Stack gap="lg">
        <Stack gap="xs">
          <Title order={3} size="h5">Composer</Title>
          <Select
            label="Send shortcut"
            value={sendShortcut}
            onChange={(value) => onSendShortcutChange((value || "shift-enter") as SendShortcut)}
            data={sendShortcutOptions()}
            allowDeselect={false}
          />
          <Text size="xs" c="dimmed">Current send shortcut: {sendShortcutLabel(sendShortcut)}</Text>
        </Stack>
        <Stack gap="xs">
          <Title order={3} size="h5">Notifications</Title>
          <Switch
            label="In-app toast notifications"
            checked={toastNotificationsEnabled}
            onChange={(event) => onToastNotificationsChange(event.currentTarget.checked)}
          />
          <Switch
            label="Desktop notifications"
            description={notificationPermission === "denied" ? "Browser permission is denied. Enable notifications in browser settings." : "Only shown when this page is not focused."}
            checked={desktopNotificationsEnabled}
            onChange={(event) => onDesktopNotificationsChange(event.currentTarget.checked)}
          />
          {notificationPermission === "default" && desktopNotificationsEnabled && (
            <Button variant="light" onClick={onRequestNotifications}>Enable browser notifications</Button>
          )}
          {notificationPermission === "granted" && <Badge color="green" variant="light">browser notifications allowed</Badge>}
        </Stack>
        <Stack gap="xs">
          <Title order={3} size="h5">Print</Title>
          <Stack gap={6}>
            <Group justify="space-between" gap="xs">
              <Text size="sm" fw={600}>Page margin</Text>
              <Text size="sm" c="dimmed">{printMarginMm}mm</Text>
            </Group>
            <Slider
              aria-label="Print page margin"
              label={(value) => `${value}mm`}
              max={40}
              min={0}
              onChange={onPrintMarginChange}
              step={1}
              value={printMarginMm}
            />
            <Text size="xs" c="dimmed">Used when printing markdown messages.</Text>
          </Stack>
          <Switch
            label="Debug print area"
            description="Draws a border and light backgrounds around printable areas."
            checked={printDebugEnabled}
            onChange={(event) => onPrintDebugChange(event.currentTarget.checked)}
          />
        </Stack>
        <Stack gap="xs">
          <Title order={3} size="h5">Sound alerts</Title>
          <Switch
            label="Play sounds for completions and input requests"
            checked={soundAlertsEnabled}
            onChange={(event) => onSoundAlertsChange(event.currentTarget.checked)}
          />
          <Stack gap={6}>
            <Group justify="space-between" gap="xs">
              <Text size="sm" fw={600}>Volume</Text>
              <Text size="sm" c="dimmed">{Math.round(soundAlertVolume * 100)}%</Text>
            </Group>
            <Slider
              aria-label="Sound alert volume"
              disabled={!soundAlertsEnabled}
              label={(value) => `${value}%`}
              max={100}
              min={0}
              onChange={(value) => onSoundAlertVolumeChange(value / 100)}
              step={5}
              value={Math.round(soundAlertVolume * 100)}
            />
          </Stack>
          <Group gap="xs">
            <Button variant="light" disabled={!soundAlertsEnabled} onClick={onPreviewInputSound}>Preview input</Button>
            <Button variant="light" disabled={!soundAlertsEnabled} onClick={onPreviewDoneSound}>Preview done</Button>
          </Group>
        </Stack>
        <Stack gap="xs">
          <Title order={3} size="h5">Build</Title>
          <Group gap="xs">
            <Text size="sm" c="dimmed">Commit</Text>
            <Code>{buildInfo.commit}</Code>
          </Group>
          <Group gap="xs">
            <Text size="sm" c="dimmed">Built</Text>
            <Code>{formatBuildTime(buildInfo.buildTime)}</Code>
          </Group>
        </Stack>
      </Stack>
    </Modal>
  );
}

function sendShortcutOptions() {
  return [
    { value: "shift-enter", label: "Shift + Enter" },
    { value: "ctrl-enter", label: "Ctrl + Enter" },
    { value: "meta-enter", label: "Cmd/Ctrl + Enter" },
    { value: "enter", label: "Enter" },
  ];
}

function sendShortcutLabel(shortcut: SendShortcut) {
  return shortcut === "meta-enter" ? "Cmd/Ctrl + Enter" : "Shift + Enter";
}
