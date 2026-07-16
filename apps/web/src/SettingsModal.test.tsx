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
  onToastNotificationsChange: vi.fn(),
  opened: true,
  printDebugEnabled: false,
  printCustomFontFamily: "",
  printFontPreset: "system" as const,
  printFontSizePt: 11,
  printMarginMm: 18,
  sendShortcut: "shift-enter" as const,
  soundAlertVolume: 0.6,
  soundAlertsEnabled: true,
  storageBusy: false,
  storageStats: emptyStorageStats(),
  toastNotificationsEnabled: true,
};

describe("SettingsModal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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
    await userEvent.click(screen.getByRole("button", { name: "Clear message cache" }));

    expect(confirmSpy).toHaveBeenCalledOnce();
    expect(confirmSpy.mock.calls[0][0]).toContain("Clear cached messages");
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
    await userEvent.click(screen.getByRole("button", { name: "Clear message cache" }));

    expect(window.confirm).toHaveBeenCalledOnce();
    expect(onClearMessageCache).not.toHaveBeenCalled();
  });
});
