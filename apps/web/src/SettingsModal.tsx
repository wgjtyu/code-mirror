import { useEffect, useState } from "react";
import { Badge, Button, Code, Group, Modal, SegmentedControl, Select, SimpleGrid, Slider, Stack, Switch, Tabs, Text, TextInput, Title, useMantineColorScheme, type MantineColorScheme } from "@mantine/core";
import { BrowserNotificationPermission } from "./useNotifications";
import { PrintFontPreset, PrintLayout, SendShortcut } from "./store";
import { PRINT_MAX_MARGIN_MM, PRINT_MIN_MARGIN_MM, type PrintMarginSide, type PrintMarginsMm } from "./printSettings";
import { buildInfo, formatBuildTime } from "./buildInfo";
import { canUseIndexedDB } from "./indexedDbStorage";
import { ConnectionInfoPanel } from "./ConnectionInfoPanel";
import { StorageDetailsView } from "./StorageDetailsView";
import { formatBytes } from "./formatBytes";
import { useMobileOverlay } from "./useMobileOverlayHistory";
import { WebPushStatus } from "./useWebPush";
import { ServerChanController } from "./useServerChan";
import { formatLocalDateTime } from "./timeUtils";

export function SettingsModal({
  desktopNotificationsEnabled,
  deviceId,
  deviceName,
  deviceOnline,
  notificationPermission,
  onClose,
  onClearMessageCache,
  onRequestNotifications,
  onRefreshStorageStats,
  onDesktopNotificationsChange,
  onSendShortcutChange,
  onSoundAlertVolumeChange,
  onSoundAlertsChange,
  onPreviewDoneSound,
  onPreviewInputSound,
  onPrintDebugChange,
  onPrintCustomFontFamilyChange,
  onPrintFontPresetChange,
  onPrintFontSizeChange,
  onPrintMarginsChange,
  onPrintLayoutChange,
  onToastNotificationsChange,
  onWebPushSubscribe,
  onWebPushDisable,
  opened,
  printDebugEnabled,
  printCustomFontFamily,
  printFontPreset,
  printFontSizePt,
  printMarginsMm,
  printLayout,
  sendShortcut,
  serverChan,
  soundAlertVolume,
  soundAlertsEnabled,
  storageBusy,
  storageStats,
  toastNotificationsEnabled,
  webPushStatus,
}: {
  desktopNotificationsEnabled: boolean;
  deviceId?: string;
  deviceName?: string;
  deviceOnline: boolean;
  notificationPermission: BrowserNotificationPermission;
  onClose: () => void;
  onClearMessageCache: () => void;
  onRequestNotifications: () => void;
  onRefreshStorageStats: () => void;
  onDesktopNotificationsChange: (enabled: boolean) => void;
  onSendShortcutChange: (value: SendShortcut) => void;
  onSoundAlertVolumeChange: (volume: number) => void;
  onSoundAlertsChange: (enabled: boolean) => void;
  onPreviewDoneSound: () => void;
  onPreviewInputSound: () => void;
  onPrintDebugChange: (enabled: boolean) => void;
  onPrintCustomFontFamilyChange: (fontFamily: string) => void;
  onPrintFontPresetChange: (preset: PrintFontPreset) => void;
  onPrintFontSizeChange: (fontSizePt: number) => void;
  onPrintMarginsChange: (margins: Partial<PrintMarginsMm>) => void;
  onPrintLayoutChange: (layout: PrintLayout) => void;
  onToastNotificationsChange: (enabled: boolean) => void;
  onWebPushSubscribe: () => void;
  onWebPushDisable: () => void;
  opened: boolean;
  printDebugEnabled: boolean;
  printCustomFontFamily: string;
  printFontPreset: PrintFontPreset;
  printFontSizePt: number;
  printMarginsMm: PrintMarginsMm;
  printLayout: PrintLayout;
  sendShortcut: SendShortcut;
  serverChan: ServerChanController;
  soundAlertVolume: number;
  soundAlertsEnabled: boolean;
  storageBusy: boolean;
  storageStats: StorageStats;
  toastNotificationsEnabled: boolean;
  webPushStatus: WebPushStatus;
}) {
  const { handleClose } = useMobileOverlay("settings", opened, onClose);
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const [activeTab, setActiveTab] = useState("general");
  const [sendkeyDraft, setSendkeyDraft] = useState("");
  const [storageDetailsOpen, setStorageDetailsOpen] = useState(false);

  useEffect(() => {
    if (opened) return;
    setActiveTab("general");
    setStorageDetailsOpen(false);
  }, [opened]);

  async function saveServerChanSendKey() {
    const value = sendkeyDraft.trim();
    if (!value) return;
    if (await serverChan.saveSendKey(value)) setSendkeyDraft("");
  }

  async function removeServerChanSendKey() {
    if (!window.confirm("Remove the ServerChan³ SendKey? Phone push will stop.")) return;
    await serverChan.removeSendKey();
  }
  return (
    <Modal opened={opened} onClose={handleClose} title={storageDetailsOpen ? "Storage details" : "Settings"} centered size="lg" closeButtonProps={{ "aria-label": "Close settings" }}>
      {storageDetailsOpen ? (
        <StorageDetailsView onBack={() => setStorageDetailsOpen(false)} />
      ) : (
      <Tabs keepMounted={false} onChange={(value) => setActiveTab(value || "general")} value={activeTab}>
        <Tabs.List mb="md">
          <Tabs.Tab value="general">General</Tabs.Tab>
          <Tabs.Tab value="connection">Connection</Tabs.Tab>
          <Tabs.Tab value="notifications">Notifications</Tabs.Tab>
          <Tabs.Tab value="print">Print</Tabs.Tab>
          <Tabs.Tab value="storage">Storage</Tabs.Tab>
          <Tabs.Tab value="about">About</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="general">
          <Stack gap="lg">
            <Stack gap="xs">
              <Title order={3} size="h5">Appearance</Title>
              <SegmentedControl
                aria-label="Color scheme"
                data={[
                  { value: "auto", label: "Auto" },
                  { value: "light", label: "Light" },
                  { value: "dark", label: "Dark" },
                ]}
                fullWidth
                onChange={(value) => setColorScheme(value as MantineColorScheme)}
                value={colorScheme}
              />
              <Text size="xs" c="dimmed" data-testid="color-scheme-hint">{colorSchemeHint(colorScheme)}</Text>
            </Stack>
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
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="connection">
          <ConnectionInfoPanel deviceId={deviceId} deviceName={deviceName} deviceOnline={deviceOnline} />
        </Tabs.Panel>

        <Tabs.Panel value="notifications">
          <Stack gap="lg">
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
              <Title order={3} size="h5">Push notifications</Title>
              {webPushStatus.state === "subscribed" && (
                <Stack gap={6}>
                  <Group gap="xs" align="center">
                    <Badge color="green" variant="light">Push notifications enabled</Badge>
                    <Button variant="light" color="red" onClick={onWebPushDisable}>Disable push</Button>
                  </Group>
                  <Text size="sm" c="dimmed">While an app page is open, notifications stay in the app instead of being pushed.</Text>
                </Stack>
              )}
              {webPushStatus.state === "default" && (
                <Stack gap={6}>
                  <Text size="sm" c="dimmed">Receive notifications for task completions, approvals, and questions, even when this page is closed. While an app page is open, notifications stay in the app instead of being pushed.</Text>
                  <Button variant="light" onClick={onWebPushSubscribe}>Enable push</Button>
                </Stack>
              )}
              {webPushStatus.state === "subscribing" && (
                <Text size="sm" c="dimmed">Setting up push notifications…</Text>
              )}
              {webPushStatus.state === "denied" && (
                <Text size="sm" c="dimmed">Browser notification permission is denied. Enable notifications for this site in your browser or device settings to receive push notifications.</Text>
              )}
              {webPushStatus.state === "not-installed" && (
                <Text size="sm" c="dimmed">On iOS or iPadOS, push notifications require installing this app to your Home Screen. Use the Share menu and choose “Add to Home Screen”.</Text>
              )}
              {webPushStatus.state === "unsupported" && (
                <Text size="sm" c="dimmed">This browser does not support Web Push notifications.</Text>
              )}
              {webPushStatus.state === "disabled" && (
                <Text size="sm" c="dimmed">Push notifications are unavailable because Cloud has disabled Web Push for this deployment.</Text>
              )}
              {webPushStatus.state === "error" && (
                <Text size="sm" c="red">Push notification setup failed: {webPushStatus.message || "unknown error"}</Text>
              )}
            </Stack>
            <Stack gap="xs">
              <Title order={3} size="h5">Phone push (ServerChan³)</Title>
              <Text size="sm" c="dimmed">Send notifications to your phone through ServerChan³. Paste the SendKey from your ServerChan account.</Text>
              <Group align="flex-end" gap="xs" wrap="nowrap">
                <TextInput
                  aria-label="ServerChan³ SendKey"
                  label="SendKey"
                  placeholder={serverChan.config?.configured ? serverChan.config.sendkeyHint || "configured" : "sctp1234t..."}
                  value={sendkeyDraft}
                  onChange={(event) => setSendkeyDraft(event.currentTarget.value)}
                  style={{ flex: 1 }}
                />
                <Button variant="light" disabled={!sendkeyDraft.trim() || serverChan.busy} onClick={() => { void saveServerChanSendKey(); }}>
                  {serverChan.config?.configured ? "Replace" : "Save"}
                </Button>
                {serverChan.config?.configured && (
                  <Button variant="light" color="red" disabled={serverChan.busy} onClick={() => { void removeServerChanSendKey(); }}>Remove</Button>
                )}
              </Group>
              <Switch
                label="Push notifications to phone"
                description="Approvals, questions, and task completions are pushed to your phone. Use the header switch to mute it quickly."
                checked={Boolean(serverChan.config?.enabled)}
                disabled={!serverChan.config?.configured || serverChan.busy}
                onChange={(event) => { void serverChan.setEnabled(event.currentTarget.checked); }}
              />
              <Group gap="xs" align="center">
                <Button
                  variant="light"
                  disabled={!serverChan.config?.configured}
                  loading={serverChan.testState === "sending"}
                  onClick={() => { void serverChan.sendTest(); }}
                >
                  Send test push
                </Button>
                {serverChan.testState === "sent" && <Text size="sm" c="green">Test push sent.</Text>}
                {serverChan.testState === "failed" && <Text size="sm" c="red">Test push failed.</Text>}
              </Group>
              {serverChan.error && <Text size="sm" c="red" data-testid="serverchan-error">{serverChan.error}</Text>}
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
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="print">
          <Stack gap="xs">
            <Title order={3} size="h5">Print</Title>
            <Select
              label="Layout"
              value={printLayout}
              onChange={(value) => onPrintLayoutChange((value || "portrait") as PrintLayout)}
              data={[
                { value: "portrait", label: "Portrait, single column" },
                { value: "landscape-two-column", label: "Landscape A4, two columns" },
              ]}
              allowDeselect={false}
            />
            <Select
              label="Font"
              value={printFontPreset}
              onChange={(value) => onPrintFontPresetChange((value || "system") as PrintFontPreset)}
              data={printFontOptions()}
              allowDeselect={false}
            />
            {printFontPreset === "custom" && (
              <TextInput
                label="Custom font family"
                placeholder={'Inter, "PingFang SC", sans-serif'}
                value={printCustomFontFamily}
                onChange={(event) => onPrintCustomFontFamilyChange(event.currentTarget.value)}
              />
            )}
            <Stack gap={6}>
              <Group justify="space-between" gap="xs">
                <Text size="sm" fw={600}>Font size</Text>
                <Text size="sm" c="dimmed">{printFontSizePt}pt</Text>
              </Group>
              <Slider
                aria-label="Print font size"
                label={(value) => `${value}pt`}
                max={18}
                min={8}
                onChange={onPrintFontSizeChange}
                step={1}
                value={printFontSizePt}
              />
            </Stack>
            <Stack gap={6}>
              <Text size="sm" fw={600}>Page margins (mm)</Text>
              <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="md">
                {printMarginSideOptions().map(({ side, label }) => (
                  <Stack key={side} gap={4}>
                    <Group justify="space-between" gap="xs">
                      <Text size="xs" fw={600}>{label}</Text>
                      <Text size="xs" c="dimmed">{printMarginsMm[side]}mm</Text>
                    </Group>
                    <Slider
                      thumbLabel={`Print ${side} margin`}
                      label={(value) => `${value}mm`}
                      max={PRINT_MAX_MARGIN_MM}
                      min={PRINT_MIN_MARGIN_MM}
                      onChange={(value) => onPrintMarginsChange({ [side]: value })}
                      step={1}
                      value={printMarginsMm[side]}
                    />
                  </Stack>
                ))}
              </SimpleGrid>
              <Text size="xs" c="dimmed">Used when printing markdown messages. Each side can be adjusted.</Text>
            </Stack>
            <Switch
              label="Debug print area"
              description="Draws a border and light backgrounds around printable areas."
              checked={printDebugEnabled}
              onChange={(event) => onPrintDebugChange(event.currentTarget.checked)}
            />
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="storage">
          <Stack gap="xs">
            <Title order={3} size="h5">Storage</Title>
            <Group gap="xs">
              <Text size="sm" c="dimmed">Backend</Text>
              <Badge color={storageStats.indexedDbAvailable ? "green" : "yellow"} variant="light">{storageStats.indexedDbAvailable ? "IndexedDB" : "localStorage fallback"}</Badge>
            </Group>
            <Group gap="xs">
              <Text size="sm" c="dimmed">Estimated usage</Text>
              <Code>{formatBytes(storageStats.usageBytes)} / {formatBytes(storageStats.quotaBytes)}</Code>
            </Group>
            <Group gap="xs">
              <Text size="sm" c="dimmed">Message cache</Text>
              <Code>{storageStats.messageCacheSessions} sessions / {storageStats.messageCacheMessages} messages</Code>
              <Button aria-label="View message cache details" onClick={() => setStorageDetailsOpen(true)} size="compact-xs" variant="subtle">Details</Button>
            </Group>
            {storageStats.messageCacheUpdatedAt > 0 && <Text size="xs" c="dimmed">Last message cache write: {formatLocalDateTime(storageStats.messageCacheUpdatedAt)}</Text>}
            <Group gap="xs">
              <Text size="sm" c="dimmed">Attachment drafts</Text>
              <Code>{storageStats.attachmentDraftSessions} sessions / {formatBytes(storageStats.attachmentDraftBytes)}</Code>
            </Group>
            {storageStats.attachmentDraftUpdatedAt > 0 && <Text size="xs" c="dimmed">Last attachment draft write: {formatLocalDateTime(storageStats.attachmentDraftUpdatedAt)}</Text>}
            <Group gap="xs">
              <Button variant="light" loading={storageBusy} onClick={onRefreshStorageStats}>Refresh storage stats</Button>
              <Button color="red" variant="light" loading={storageBusy} onClick={() => {
                if (window.confirm("Clear local caches? This will remove all locally cached message content and saved attachment drafts for all sessions. The cache will be rebuilt as you view sessions. This cannot be undone.")) {
                  onClearMessageCache();
                }
              }}>Clear local caches</Button>
            </Group>
          </Stack>
        </Tabs.Panel>

        <Tabs.Panel value="about">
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
        </Tabs.Panel>
      </Tabs>
      )}
    </Modal>
  );
}

export type StorageStats = {
  indexedDbAvailable: boolean;
  usageBytes: number;
  quotaBytes: number;
  messageCacheSessions: number;
  messageCacheMessages: number;
  messageCacheUpdatedAt: number;
  attachmentDraftSessions: number;
  attachmentDraftBytes: number;
  attachmentDraftUpdatedAt: number;
};

export function emptyStorageStats(): StorageStats {
  return {
    indexedDbAvailable: canUseIndexedDB(),
    usageBytes: 0,
    quotaBytes: 0,
    messageCacheSessions: 0,
    messageCacheMessages: 0,
    messageCacheUpdatedAt: 0,
    attachmentDraftSessions: 0,
    attachmentDraftBytes: 0,
    attachmentDraftUpdatedAt: 0,
  };
}

function sendShortcutOptions() {
  return [
    { value: "shift-enter", label: "Shift + Enter" },
    { value: "ctrl-enter", label: "Ctrl + Enter" },
    { value: "meta-enter", label: "Cmd/Ctrl + Enter" },
    { value: "enter", label: "Enter" },
  ];
}

function printMarginSideOptions(): Array<{ side: PrintMarginSide; label: string }> {
  return [
    { side: "top", label: "Top" },
    { side: "right", label: "Right" },
    { side: "bottom", label: "Bottom" },
    { side: "left", label: "Left" },
  ];
}

function printFontOptions() {
  return [
    { value: "system", label: "System Sans" },
    { value: "serif", label: "Serif" },
    { value: "mono", label: "Mono" },
    { value: "chinese-sans", label: "Chinese Sans" },
    { value: "chinese-serif", label: "Chinese Serif" },
    { value: "custom", label: "Custom" },
  ];
}

function sendShortcutLabel(shortcut: SendShortcut) {
  return shortcut === "meta-enter" ? "Cmd/Ctrl + Enter" : "Shift + Enter";
}

function colorSchemeHint(colorScheme: MantineColorScheme) {
  if (colorScheme === "auto") return "Follows your system light or dark setting.";
  return colorScheme === "dark" ? "Always uses the dark theme." : "Always uses the light theme.";
}
