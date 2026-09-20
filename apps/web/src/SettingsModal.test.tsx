import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsModal, emptyStorageStats } from "./SettingsModal";

const baseProps = {
  desktopNotificationsEnabled: true,
  notificationPermission: "granted" as const,
  onClose: vi.fn(),
  onClearMessageCache: vi.fn(),
  onRequestNotifications: vi.fn(),
  onRefreshStorageStats: vi.fn(),
  onDesktopNotificationsChange: vi.fn(),
  onSendShortcutChange: vi.fn(),
  onSoundAlertVolumeChange: vi.fn(),
  onSoundAlertsChange: vi.fn(),
  onPreviewDoneSound: vi.fn(),
  onPreviewInputSound: vi.fn(),
  onPrintDebugChange: vi.fn(),
  onPrintCustomFontFamilyChange: vi.fn(),
  onPrintFontPresetChange: vi.fn(),
  onPrintFontSizeChange: vi.fn(),
  onPrintMarginChange: vi.fn(),
  onPrintLayoutChange: vi.fn(),
  onToastNotificationsChange: vi.fn(),
  onWebPushSubscribe: vi.fn(),
  onWebPushDisable: vi.fn(),
  opened: true,
  printDebugEnabled: false,
  printCustomFontFamily: "",
  printFontPreset: "system" as const,
  printFontSizePt: 11,
  printMarginMm: 18,
  printLayout: "portrait" as const,
  sendShortcut: "shift-enter" as const,
  soundAlertVolume: 0.6,
  soundAlertsEnabled: true,
  storageBusy: false,
  storageStats: emptyStorageStats(),
  toastNotificationsEnabled: true,
  webPushStatus: { state: "default" as const, reason: "permission-default" as const },
};

describe("SettingsModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-mantine-color-scheme");
  });

  it("applies the color scheme selected in Appearance", async () => {
    render(
      <MantineProvider defaultColorScheme="auto">
        <SettingsModal {...baseProps} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("tab", { name: "General" }));
    await userEvent.click(screen.getByRole("radio", { name: "Dark" }));

    expect(window.localStorage.getItem("mantine-color-scheme-value")).toBe("dark");
    expect(document.documentElement.getAttribute("data-mantine-color-scheme")).toBe("dark");
    expect(screen.getByTestId("color-scheme-hint")).toHaveTextContent("Always uses the dark theme.");
  });

  it("describes the automatic color scheme as system-driven", async () => {
    render(
      <MantineProvider defaultColorScheme="auto">
        <SettingsModal {...baseProps} />
      </MantineProvider>,
    );

    expect(screen.getByTestId("color-scheme-hint")).toHaveTextContent("Follows your system light or dark setting.");
  });

  it("calls onClearMessageCache only after user confirms", async () => {
    const onClearMessageCache = vi.fn();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} onClearMessageCache={onClearMessageCache} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("tab", { name: "Storage" }));
    await userEvent.click(screen.getByRole("button", { name: "Clear local caches" }));

    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(confirmSpy.mock.calls[0][0]).toContain("Clear local caches");
    expect(onClearMessageCache).toHaveBeenCalledOnce();
  });

  it("does not call onClearMessageCache when user cancels confirmation", async () => {
    const onClearMessageCache = vi.fn();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} onClearMessageCache={onClearMessageCache} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("tab", { name: "Storage" }));
    await userEvent.click(screen.getByRole("button", { name: "Clear local caches" }));

    expect(window.confirm).toHaveBeenCalledOnce();
    expect(onClearMessageCache).not.toHaveBeenCalled();
  });

  it("shows an Enable push control when web push is in the default state", async () => {
    const onWebPushSubscribe = vi.fn();
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} onWebPushSubscribe={onWebPushSubscribe} webPushStatus={{ state: "default", reason: "permission-default" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    await userEvent.click(screen.getByRole("button", { name: "Enable push" }));
    expect(onWebPushSubscribe).toHaveBeenCalledOnce();
  });

  it("shows an iOS install hint when web push support requires installation", async () => {
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} webPushStatus={{ state: "not-installed", reason: "ios-requires-installed" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/Add to Home Screen/i)).toBeInTheDocument();
  });

  it("explains the browser settings path when web push permission is denied", async () => {
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} webPushStatus={{ state: "denied", reason: "permission-denied" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/browser or device settings/i)).toBeInTheDocument();
  });

  it("shows that Cloud has disabled web push when its configuration reports it", async () => {
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} webPushStatus={{ state: "disabled", reason: "cloud-disabled" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/Cloud has disabled Web Push/i)).toBeInTheDocument();
  });

  it("explains when the browser does not support web push", async () => {
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} webPushStatus={{ state: "unsupported", reason: "browser-unsupported", message: "no-service-worker" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/does not support Web Push/i)).toBeInTheDocument();
  });

  it("shows the failure message when web push setup errors", async () => {
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} webPushStatus={{ state: "error", message: "vapid key unavailable" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/Push notification setup failed: vapid key unavailable/i)).toBeInTheDocument();
  });

  it("shows a subscribed state with a Disable push action", async () => {
    const onWebPushDisable = vi.fn();
    render(
      <MantineProvider>
        <SettingsModal {...baseProps} onWebPushDisable={onWebPushDisable} webPushStatus={{ state: "subscribed", subscriptionEndpoint: "https://push.example.test/sub/1" }} />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByRole("tab", { name: "Notifications" }));
    expect(screen.getByText(/Push notifications enabled/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Disable push" }));
    expect(onWebPushDisable).toHaveBeenCalledOnce();
  });
});
