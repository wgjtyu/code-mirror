import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell, MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { ConsoleHeader } from "./ConsoleHeader";

const noop = () => {};

function renderHeader(overrides: Partial<{
  mobile: boolean;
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
}> = {}) {
  const props = {
    answeringQuestionId: "",
    approvingPermissionAction: null,
    currentUser: { id: "u_1", username: "demo", role: "member" },
    desktopPermission: "granted" as const,
    deviceNames: {},
    onChangePassword: noop,
    onClearNotifications: overrides.onClearNotifications ?? noop,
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
    mobileBackVisible: false,
    mobileTitle: "Code Mirror",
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
});
