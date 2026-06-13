import { Badge, Button, Modal, Select, Stack, Switch, Text, Title } from "@mantine/core";
import { BrowserNotificationPermission } from "./useNotifications";
import { SendShortcut } from "./store";

export function SettingsModal({
  desktopNotificationsEnabled,
  notificationPermission,
  onClose,
  onRequestNotifications,
  onDesktopNotificationsChange,
  onSendShortcutChange,
  onSoundAlertsChange,
  onTestSound,
  onToastNotificationsChange,
  opened,
  sendShortcut,
  soundAlertsEnabled,
  toastNotificationsEnabled,
}: {
  desktopNotificationsEnabled: boolean;
  notificationPermission: BrowserNotificationPermission;
  onClose: () => void;
  onRequestNotifications: () => void;
  onDesktopNotificationsChange: (enabled: boolean) => void;
  onSendShortcutChange: (value: SendShortcut) => void;
  onSoundAlertsChange: (enabled: boolean) => void;
  onTestSound: () => void;
  onToastNotificationsChange: (enabled: boolean) => void;
  opened: boolean;
  sendShortcut: SendShortcut;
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
          <Title order={3} size="h5">Sound alerts</Title>
          <Switch
            label="Play sounds for completions and input requests"
            checked={soundAlertsEnabled}
            onChange={(event) => onSoundAlertsChange(event.currentTarget.checked)}
          />
          <Button variant="light" disabled={!soundAlertsEnabled} onClick={onTestSound}>Test sound</Button>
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
