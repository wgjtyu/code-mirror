import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell, MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ConsoleHeader } from "./ConsoleHeader";
import { ServerChanController } from "./useServerChan";

const noop = () => {};

function serverChanStub(overrides: Partial<ServerChanController> = {}): ServerChanController {
  return {
    config: { configured: true, enabled: false, sendkeyHint: "sctp1...3456" },
    loading: false,
    busy: false,
    error: "",
    testState: "idle",
    saveSendKey: vi.fn(async () => true),
    removeSendKey: vi.fn(async () => true),
    setEnabled: vi.fn(async () => true),
    sendTest: vi.fn(async () => true),
    refresh: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderHeader(overrides: Partial<{
  mobile: boolean;
  mobileBackVisible: boolean;
  mobileTitle: string;
  desktopPermission: "default" | "denied" | "granted" | "unsupported";
  onOpenNotifications: () => void;
  onClearNotifications: () => void;
  notificationHistory: any[];
  notificationUnreadCount: number;
  onOpenSharedProject: (project: any) => void;
  onOpenSharedSession: (session: any) => void;
  sharedProjects: any[];
  sharedSessions: any[];
  pendingInteractionCount: number;
  initialRoute: string;
  onMobileBack: () => void;
  serverChan: ServerChanController;
}> = {}) {
  const props = {
    answeringQuestionId: "",
    approvingPermissionAction: null,
    currentUser: { id: "u_1", username: "demo", role: "member" },
    desktopPermission: overrides.desktopPermission ?? "granted",
    deviceNames: {},
    onChangePassword: noop,
    onClearNotifications: overrides.onClearNotifications ?? noop,
    onDeleteNotification: noop,
    onLogout: noop,
    onOpenNotifications: overrides.onOpenNotifications ?? noop,
    onManageSharedProject: noop,
    onManageSharedSession: noop,
    onOpenSharedProject: overrides.onOpenSharedProject ?? noop,
    onOpenSharedSession: overrides.onOpenSharedSession ?? noop,
    onRejectQuestion: noop,
    onRequestNotifications: noop,
    onRespondPermission: noop,
    onRespondQuestion: noop,
    onSettings: noop,
    onMobileBack: overrides.onMobileBack,
    mobileBackVisible: overrides.mobileBackVisible ?? false,
    mobileTitle: overrides.mobileTitle ?? "Code Mirror",
    mobile: overrides.mobile ?? true,
    pendingInteractionCount: overrides.pendingInteractionCount ?? 0,
    permissions: [],
    projectResources: [],
    questions: [],
    opencodeProjects: [],
    sessionProjectIndex: {},
    notificationHistory: overrides.notificationHistory ?? [],
    inboxHistory: [],
    notificationUnreadCount: overrides.notificationUnreadCount ?? 0,
    ownedProjects: [],
    ownedSessions: [],
    sharedProjects: overrides.sharedProjects ?? [],
    sharedSessions: overrides.sharedSessions ?? [],
    ...(overrides.serverChan ? { serverChan: overrides.serverChan } : {}),
  };
  return render(
    <MantineProvider env="test">
      <MemoryRouter initialEntries={[overrides.initialRoute ?? "/"]}>
        <AppShell>
          <ConsoleHeader {...props} />
        </AppShell>
      </MemoryRouter>
    </MantineProvider>,
  );
}

describe("ConsoleHeader mobile menu navigation", () => {
  it("navigates to /inbox when clicking the Inbox button", async () => {
    renderHeader({ pendingInteractionCount: 1 });

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const inboxLink = await screen.findByRole("link", { name: /Inbox \(1\)/ });
    expect(inboxLink).toHaveAttribute("href", "/inbox");

    await userEvent.click(inboxLink);
  });

  it("navigates to /shares when clicking the Shares button", async () => {
    renderHeader({
      sharedProjects: [
        { id: "p_1", deviceId: "dev_1", ownerUserId: "u_1", directory: "/workspace/app", title: "App", createdAt: "1", updatedAt: "1" },
      ],
    });

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const sharesLink = await screen.findByRole("link", { name: /Shares \(1\)/ });
    expect(sharesLink).toHaveAttribute("href", "/shares");

    await userEvent.click(sharesLink);
  });

  it("navigates to /notifications without calling onOpenNotifications when clicking Notifications", async () => {
    const onOpen = vi.fn();
    renderHeader({
      notificationHistory: [
        { id: "n_1", title: "Build flow is idle", message: "first", color: "green", createdAt: 1 },
      ],
      notificationUnreadCount: 1,
      onOpenNotifications: onOpen,
    });

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const notificationsLink = await screen.findByRole("link", { name: /Notifications \(1\)/ });
    expect(notificationsLink).toHaveAttribute("href", "/notifications");

    await userEvent.click(notificationsLink);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("does not render drawer/dialog elements for inbox/shares/notifications", () => {
    renderHeader({ pendingInteractionCount: 1 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["default", "denied", "unsupported"] as const)("keeps notification history available on mobile when permission is %s", async (desktopPermission) => {
    renderHeader({ desktopPermission });
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    expect(await screen.findByRole("link", { name: /Notifications \(0\)/ })).toBeInTheDocument();
  });
});

describe("ConsoleHeader desktop popovers", () => {
  it("renders the inbox popover button on desktop", () => {
    renderHeader({ mobile: false, pendingInteractionCount: 2 });
    expect(screen.getByRole("button", { name: /Inbox\(2\)/ })).toBeInTheDocument();
  });

  it("renders the shares popover button on desktop", () => {
    renderHeader({ mobile: false });
    expect(screen.getByRole("button", { name: /Shares\(0\)/ })).toBeInTheDocument();
  });

  it("renders the notifications popover button on desktop", () => {
    renderHeader({ mobile: false, notificationHistory: [], notificationUnreadCount: 0 });
    expect(screen.getByRole("button", { name: /Notifications \(0\)/ })).toBeInTheDocument();
  });

  it("hides the phone push switch until a SendKey is configured", () => {
    renderHeader({ mobile: false });
    expect(screen.queryByLabelText("Phone push")).not.toBeInTheDocument();
  });

  it("toggles phone push from the desktop header", async () => {
    const setEnabled = vi.fn(async () => true);
    renderHeader({ mobile: false, serverChan: serverChanStub({ setEnabled }) });
    await userEvent.click(screen.getByLabelText("Phone push"));
    expect(setEnabled).toHaveBeenCalledWith(true);
  });

  it("toggles phone push from the mobile menu", async () => {
    const setEnabled = vi.fn(async () => true);
    renderHeader({ mobile: true, serverChan: serverChanStub({ setEnabled }) });
    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    await userEvent.click(await screen.findByLabelText("Phone push"));
    expect(setEnabled).toHaveBeenCalledWith(true);
  });
});

describe("ConsoleHeader mobile back and title", () => {
  it("shows no back button on root route when mobileBackVisible is false", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: false,
      mobileTitle: "Code Mirror",
      initialRoute: "/",
    });
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Code Mirror" })).toBeInTheDocument();
  });

  it("shows mobileTitle and back button on mobile when mobileBackVisible is true", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Build app",
      onMobileBack: vi.fn(),
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Build app" })).toBeInTheDocument();
  });

  it("shows Inbox title and back button on /notifications route when mobileBackVisible is true", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Notifications",
      onMobileBack: vi.fn(),
      initialRoute: "/notifications",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Notifications" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Code Mirror" })).not.toBeInTheDocument();
  });

  it("shows page title and back button on /inbox when mobileBackVisible is true", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Inbox",
      onMobileBack: vi.fn(),
      initialRoute: "/inbox",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Inbox" })).toBeInTheDocument();
  });

  it("shows page title and back button on /shares when mobileBackVisible is true", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Shares",
      onMobileBack: vi.fn(),
      initialRoute: "/shares",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Shares" })).toBeInTheDocument();
  });

  it("shows Todos title and back button on session todos route when mobileBackVisible is true", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Todos · Build app",
      onMobileBack: vi.fn(),
      initialRoute: "/devices/dev_1/projects/proj_1/sessions/ses_1/todos",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Todos · Build app" })).toBeInTheDocument();
  });

  it("shows Tool details title and back button on tool detail route", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Tool details · Build app",
      onMobileBack: vi.fn(),
      initialRoute: "/devices/dev_1/projects/proj_1/sessions/ses_1/tools/msg_1/part_2",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Tool details · Build app" })).toBeInTheDocument();
  });

  it("shows Sub-agent title and back button on sub-agents route", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      mobileTitle: "Sub-agent · Build app",
      onMobileBack: vi.fn(),
      initialRoute: "/devices/dev_1/projects/proj_1/sessions/ses_parent/subagents/ses_child",
    });
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Sub-agent · Build app" })).toBeInTheDocument();
  });

  it("shows menu button on all routes", () => {
    renderHeader({
      mobile: true,
      mobileBackVisible: true,
      initialRoute: "/notifications",
    });
    expect(screen.getByRole("button", { name: "Open menu" })).toBeInTheDocument();
  });

  it("desktop always shows Code Mirror title and no back button regardless of route", () => {
    renderHeader({
      mobile: false,
      mobileBackVisible: true,
      mobileTitle: "Should not show",
      initialRoute: "/notifications",
    });
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Code Mirror" })).toBeInTheDocument();
  });
});
