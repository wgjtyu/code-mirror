import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppShell, MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { ConsoleHeader } from "./ConsoleHeader";
import { NotificationHistoryItem } from "./store";

const noop = () => {};

function renderHeader(overrides: Partial<{
  mobile: boolean;
  onOpenNotifications: () => void;
  onOpenNotification: (item: NotificationHistoryItem) => void;
  onClearNotifications: () => void;
  notificationHistory: NotificationHistoryItem[];
  notificationUnreadCount: number;
  onOpenSharedProject: (project: any) => void;
  onOpenSharedSession: (session: any) => void;
  onManageSharedProject: (project: any) => void;
  onManageSharedSession: (session: any) => void;
  sharedProjects: any[];
  sharedSessions: any[];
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
    onOpenNotification: overrides.onOpenNotification,
    onManageSharedProject: overrides.onManageSharedProject ?? noop,
    onManageSharedSession: overrides.onManageSharedSession ?? noop,
    onOpenSharedProject: overrides.onOpenSharedProject ?? noop,
    onOpenSharedSession: overrides.onOpenSharedSession ?? noop,
    onRejectQuestion: noop,
    onRequestNotifications: noop,
    onRespondPermission: noop,
    onRespondQuestion: noop,
    onSettings: noop,
    mobileBackVisible: false,
    mobileTitle: "Code Mirror",
    mobile: true,
    pendingInteractionCount: 0,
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
      <AppShell>
        <ConsoleHeader {...props} />
      </AppShell>
    </MantineProvider>,
  );
}

describe("ConsoleHeader mobile bottom sheets", () => {
  it("opens the notifications drawer from the menu and keeps notifications in order", async () => {
    const onOpen = vi.fn();
    const onOpenNotification = vi.fn();
    const onClear = vi.fn();
    renderHeader({
      notificationHistory: [
        { id: "n_1", title: "Build flow is idle", message: "first", color: "green", createdAt: 1, target: { projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" } },
        { id: "n_2", title: "Permission requested", message: "second", color: "orange", createdAt: 2 },
      ],
      notificationUnreadCount: 1,
      onOpenNotifications: onOpen,
      onOpenNotification,
      onClearNotifications: onClear,
    });

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));

    const notificationsButton = await screen.findByRole("button", { name: /Notifications \(1\)/ });

    await userEvent.click(notificationsButton);

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(await screen.findByRole("dialog", { name: /Notifications/ })).toBeInTheDocument();

    const items = screen.getAllByText(/Build flow is idle|Permission requested/);
    expect(items[0]).toHaveTextContent("Build flow is idle");
    expect(items[1]).toHaveTextContent("Permission requested");

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledOnce();

    await userEvent.click(items[0]);
    expect(onOpenNotification).toHaveBeenCalledWith(expect.objectContaining({ id: "n_1" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument());
  });

  it("opens the inbox drawer from the menu", async () => {
    const onRespond = vi.fn();
    const onReject = vi.fn();
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider env="test">
        <AppShell>
        <ConsoleHeader
          answeringQuestionId=""
          approvingPermissionAction={null}
          currentUser={{ id: "u_1", username: "demo", role: "member" }}
          desktopPermission="granted"
          deviceNames={{}}
          onChangePassword={noop}
          onClearNotifications={noop}
          onLogout={noop}
          onOpenNotifications={noop}
          onManageSharedProject={noop}
          onManageSharedSession={noop}
          onOpenSharedProject={noop}
          onOpenSharedSession={noop}
          onRejectQuestion={onReject}
          onRequestNotifications={noop}
          onRespondPermission={onRespondPermission}
          onRespondQuestion={onRespond}
          onSettings={noop}
          mobile
          pendingInteractionCount={1}
          permissions={[]}
          projectResources={[]}
          questions={[
            {
              id: "q_1",
              deviceId: "dev_1",
              projectPath: "/workspace/app",
              sessionID: "ses_1",
              questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "Alpha" }] }],
              createdAt: 1,
            },
          ]}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          notificationHistory={[]}
          inboxHistory={[]}
          notificationUnreadCount={0}
          ownedProjects={[]}
          ownedSessions={[]}
          sharedProjects={[]}
          sharedSessions={[]}
        />
        </AppShell>
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const inboxButton = await screen.findByRole("button", { name: /Inbox \(1\)/ });
    await userEvent.click(inboxButton);

    expect(await screen.findByRole("dialog", { name: "Inbox" })).toBeInTheDocument();
    expect(screen.getByText("opencode needs input")).toBeInTheDocument();
  });

  it("opens the shares drawer and triggers onOpenProject then closes itself", async () => {
    const onOpenProject = vi.fn();
    renderHeader({
      sharedProjects: [
        { id: "p_1", deviceId: "dev_1", ownerUserId: "u_1", directory: "/workspace/app", title: "App", createdAt: "1", updatedAt: "1" },
      ],
      onOpenSharedProject: onOpenProject,
    });

    await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const sharesButton = await screen.findByRole("button", { name: /Shares \(1\)/ });
    await userEvent.click(sharesButton);

    expect(await screen.findByRole("dialog", { name: "Shares" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "App" }));
    expect(onOpenProject).toHaveBeenCalledWith(expect.objectContaining({ id: "p_1" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Shares" })).not.toBeInTheDocument());
  });
});
