import { useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { ActionIcon, AppShell, Box, Button, FloatingIndicator, Group, Menu, Switch, Text, Title, Tooltip } from "@mantine/core";
import { deviceListDevicesPath, deviceListPath, isDeviceListDevicesSearch, recentSessionsPath, projectListPath, parseRoute } from "./routes";
import { useDisclosure } from "@mantine/hooks";
import { IconArrowLeft, IconBell, IconLayoutDashboard, IconLock, IconLogout, IconMenu2, IconSettings } from "@tabler/icons-react";
import { CurrentUser, OpencodeProject, ProjectResource, SessionResource, type PiApprovalDecision } from "./api";
import { InboxHistoryItem, NotificationHistoryItem, PendingPermission, PendingPiApproval, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, NavbarInboxPopover, PermissionResponse } from "./NavbarInbox";
import { InboxHistoryApprovalDialog, InboxManualApprovalDialog } from "./InboxInteractionModal";
import type { InboxInteraction } from "./inboxPresentation";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { NavbarNotificationsPopover } from "./NavbarNotifications";
import type { NotificationDisplayContext } from "./notificationDisplay";
import { NavbarSharedPopover } from "./NavbarShared";
import { BrowserNotificationPermission } from "./useNotifications";
import { ServerChanController } from "./useServerChan";

export function ConsoleHeader({
  answeringQuestionId,
  approvingPermissionAction,
  approvingPiApprovalAction,
  currentUser,
  desktopPermission,
  deviceNames,
  onChangePassword,
  onClearNotifications,
  onDeleteNotification,
  onLogout,
  onOpenNotifications,
  onOpenNotification,
  onRejectQuestion,
  onRequestNotifications,
  onOpenSharedProject,
  onOpenSharedSession,
  onManageSharedProject,
  onManageSharedSession,
  onRespondPermission,
  onRespondPiApproval,
  onRespondQuestion,
  onSettings,
  onMobileBack,
  mobileBackVisible = false,
  mobileTitle = "Code Mirror",
  mobile = false,
  pendingInteractionCount,
  permissions,
  piApprovals,
  canRespondPiApproval,
  projectResources,
  questions,
  opencodeProjects,
  sessionProjectIndex,
  sessionTitles,
  notificationDisplayContext,
  ownedProjects,
  ownedSessions,
  sharedProjects,
  sharedSessions,
  notificationHistory,
  inboxHistory,
  notificationUnreadCount,
  serverChan,
}: {
  answeringQuestionId: string;
  approvingPermissionAction: ApprovingPermissionAction;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  currentUser: CurrentUser | null;
  desktopPermission: BrowserNotificationPermission;
  deviceNames: Record<string, string>;
  onChangePassword: () => void;
  onClearNotifications: () => void;
  onDeleteNotification: (notificationID: string) => void;
  onLogout: () => void;
  onOpenNotifications: () => void;
  onOpenNotification?: (item: NotificationHistoryItem) => void;
  onManageSharedProject: (project: ProjectResource) => void;
  onManageSharedSession: (session: SessionResource) => void;
  onOpenSharedProject: (project: ProjectResource) => void;
  onOpenSharedSession: (session: SessionResource) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRequestNotifications: () => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onSettings: () => void;
  onMobileBack?: () => void;
  mobileBackVisible?: boolean;
  mobileTitle?: string;
  mobile?: boolean;
  pendingInteractionCount: number;
  permissions: PendingPermission[];
  piApprovals?: PendingPiApproval[];
  canRespondPiApproval?: (approval: PendingPiApproval) => boolean;
  projectResources: ProjectResource[];
  questions: PendingQuestion[];
  opencodeProjects: OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
    // 通知列表按条目类型现场拼装所需的结构化数据。
    notificationDisplayContext?: NotificationDisplayContext;
  notificationHistory: NotificationHistoryItem[];
  inboxHistory: InboxHistoryItem[];
  notificationUnreadCount: number;
  serverChan?: ServerChanController;
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  sharedProjects: ProjectResource[];
  sharedSessions: SessionResource[];
}) {
  const [menuOpened, menuHandlers] = useDisclosure(false);
  const [openInboxInteraction, setOpenInboxInteraction] = useState<InboxInteraction | null>(null);
  const [openInboxHistory, setOpenInboxHistory] = useState<InboxHistoryItem | null>(null);
  const location = useLocation();
  const showMobileBack = mobile && mobileBackVisible;
  const headerTitle = mobile ? mobileTitle : "Code Mirror";
  const route = parseRoute(location.pathname);
  const workspaceTabsRoute = mobile && route && (route.name === "devices" || route.name === "recentSessions" || route.name === "projects") ? route : null;
  const devicesTabActive = route?.name === "devices" && isDeviceListDevicesSearch(location.search);

  const inboxProps = {
    count: pendingInteractionCount,
    questions,
    permissions,
    piApprovals,
    inboxHistory,
    projectResources,
    answeringQuestionId,
    approvingPermissionAction,
    approvingPiApprovalAction,
    opencodeProjects,
    sessionProjectIndex,
    sessionTitles,
    onRespondQuestion: onRespondQuestion,
    onRejectQuestion: onRejectQuestion,
    onRespondPermission: onRespondPermission,
    onRespondPiApproval,
    canRespondPiApproval,
    onOpenInteraction: setOpenInboxInteraction,
    onOpenHistory: setOpenInboxHistory,
  };
  const sharedProps = {
    deviceNames,
    projects: sharedProjects,
    sessions: sharedSessions,
    ownedProjects,
    ownedSessions,
    onOpenProject: onOpenSharedProject,
    onOpenSession: onOpenSharedSession,
    onManageProject: onManageSharedProject,
    onManageSession: onManageSharedSession,
  };
  const notificationProps = {
    notifications: notificationHistory,
    unreadCount: notificationUnreadCount,
    onClear: onClearNotifications,
    onDeleteNotification,
    onOpen: onOpenNotifications,
    onOpenNotification,
    displayContext: notificationDisplayContext,
  };

  return (
    <AppShell.Header className="app-navbar">
       <Box className={workspaceTabsRoute ? "app-navbar-inner app-navbar-inner-with-tabs" : "app-navbar-inner"}>
        <Box className="navbar-brand">
          {showMobileBack && (
            <ActionIcon aria-label="Back" className="mobile-back-button" color="blue" variant="light" onClick={onMobileBack}>
              <IconArrowLeft size={20} stroke={2.3} />
            </ActionIcon>
          )}
          <Title order={1} className="navbar-title">{headerTitle}</Title>
        </Box>
        {workspaceTabsRoute && (
          workspaceTabsRoute.name === "devices" ? (
            <MobileWorkspaceTabs
              tabs={[
                { key: "recent", label: "Recent", to: deviceListPath, state: { showDeviceList: true }, active: !devicesTabActive },
                { key: "devices", label: "Devices", to: deviceListDevicesPath, state: { showDeviceList: true }, active: devicesTabActive },
              ]}
            />
          ) : (
            <MobileWorkspaceTabs
              tabs={[
                { key: "recent", label: "Recent", to: recentSessionsPath(workspaceTabsRoute.deviceId), state: workspaceTabsRoute.name === "projects" ? { returnTo: location.pathname } : location.state, active: workspaceTabsRoute.name === "recentSessions" },
                { key: "projects", label: "Projects", to: projectListPath(workspaceTabsRoute.deviceId), active: workspaceTabsRoute.name === "projects" },
              ]}
            />
          )
        )}
        {mobile ? (
          <Group gap="xs" className="topbar-actions mobile-topbar-actions">
            <Menu position="bottom-end" shadow="xl" width={280} closeOnItemClick={false} withinPortal opened={menuOpened} onChange={(value) => (value ? menuHandlers.open() : menuHandlers.close())}>
              <Menu.Target>
                <ActionIcon aria-label="Open menu" aria-expanded={menuOpened} className="mobile-header-menu-button" color="blue" variant="light" onClick={menuHandlers.toggle}>
                  <IconMenu2 size={22} stroke={2.3} />
                  {(pendingInteractionCount + notificationUnreadCount) > 0 && <span className="mobile-header-menu-badge" aria-hidden="true" />}
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown className="mobile-header-menu-dropdown">
                <Box className="mobile-header-menu-popovers">
                  <Button
                    component={Link}
                    to="/inbox"
                    state={{ returnTo: location.pathname + location.search }}
                    fullWidth
                    justify="space-between"
                    className={pendingInteractionCount > 0 ? "navbar-inbox-button active" : "navbar-inbox-button"}
                    variant={pendingInteractionCount > 0 ? "filled" : "light"}
                    color={pendingInteractionCount > 0 ? "orange" : "blue"}
                    onClick={menuHandlers.close}
                  >
                    <span>Inbox ({pendingInteractionCount})</span>
                  </Button>
                  <Button
                    component={Link}
                    to="/shares"
                    state={{ returnTo: location.pathname + location.search }}
                    fullWidth
                    justify="space-between"
                    className="navbar-shared-button"
                    variant={(sharedProjects.length + sharedSessions.length) > 0 ? "filled" : "light"}
                    color={(sharedProjects.length + sharedSessions.length) > 0 ? "cyan" : "blue"}
                    onClick={menuHandlers.close}
                  >
                    <span>Shares ({(sharedProjects.length + sharedSessions.length)})</span>
                  </Button>
                  {desktopPermission === "default" && (
                    <Button fullWidth justify="flex-start" leftSection={<IconBell size={18} stroke={2.1} />} variant="light" onClick={() => { menuHandlers.close(); onRequestNotifications(); }}>
                      Enable notifications
                    </Button>
                  )}
                  <Button
                      component={Link}
                      to="/notifications"
                      state={{ returnTo: location.pathname + location.search }}
                      fullWidth
                      justify="space-between"
                      variant="light"
                      color={notificationUnreadCount > 0 ? "orange" : "green"}
                      onClick={menuHandlers.close}
                    >
                      <span>Notifications ({notificationUnreadCount > 0 ? notificationUnreadCount : notificationHistory.length})</span>
                    </Button>
                  {serverChan?.config?.configured && (
                    <Group justify="space-between" gap="sm" className="mobile-header-phone-push-switch">
                      <Text size="sm" fw={700}>Phone push</Text>
                      <Switch
                        aria-label="Phone push"
                        checked={serverChan.config.enabled}
                        disabled={serverChan.busy}
                        onChange={(event) => { void serverChan.setEnabled(event.currentTarget.checked); }}
                      />
                    </Group>
                  )}
                  {currentUser?.role === "admin" && (
                    <Button component={Link} fullWidth justify="flex-start" leftSection={<IconLayoutDashboard size={18} stroke={2.1} />} to="/admin" variant="light" onClick={menuHandlers.close}>
                      Admin
                    </Button>
                  )}
                </Box>
                {currentUser && (
                  <>
                    <Menu.Divider />
                    <Menu.Label>{currentUser.username}</Menu.Label>
                    <Menu.Item leftSection={<IconSettings size={17} stroke={2.1} />} onClick={() => { menuHandlers.close(); onSettings(); }}>Settings</Menu.Item>
                    <Menu.Item leftSection={<IconLock size={17} stroke={2.1} />} onClick={() => { menuHandlers.close(); onChangePassword(); }}>Change password</Menu.Item>
                    <Menu.Item color="red" leftSection={<IconLogout size={17} stroke={2.1} />} onClick={() => { menuHandlers.close(); onLogout(); }}>Logout</Menu.Item>
                  </>
                )}
              </Menu.Dropdown>
            </Menu>
          </Group>
        ) : (
          <Group gap="xs" className="topbar-actions">
            <NavbarInboxPopover {...inboxProps} />
            <NavbarSharedPopover {...sharedProps} />
            {desktopPermission === "default" && <Button variant="light" onClick={onRequestNotifications}>Enable notifications</Button>}
            <NavbarNotificationsPopover {...notificationProps} />
            {serverChan?.config?.configured && (
              <Tooltip label={serverChan.config.enabled ? "Phone push is on" : "Phone push is muted"}>
                <Switch
                  aria-label="Phone push"
                  checked={serverChan.config.enabled}
                  className="navbar-phone-push-switch"
                  disabled={serverChan.busy}
                  label="Phone push"
                  onChange={(event) => { void serverChan.setEnabled(event.currentTarget.checked); }}
                  size="sm"
                />
              </Tooltip>
            )}
            {currentUser?.role === "admin" && <Button component={Link} to="/admin" variant="light">后台管理</Button>}
            {currentUser && (
              <Menu position="bottom-end" shadow="md" width={200}>
                <Menu.Target><Button variant="light" rightSection={<span aria-hidden="true">▾</span>}>{currentUser.username}</Button></Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item onClick={onSettings}>Settings</Menu.Item>
                  <Menu.Item onClick={onChangePassword}>Change password</Menu.Item>
                  <Menu.Item color="red" onClick={onLogout}>Logout</Menu.Item>
                </Menu.Dropdown>
              </Menu>
            )}
          </Group>
        )}
      </Box>
      <InboxManualApprovalDialog
        interaction={openInboxInteraction}
        inboxProps={inboxProps}
        onClose={() => setOpenInboxInteraction(null)}
      />
      <InboxHistoryApprovalDialog
        entry={openInboxHistory}
        inboxProps={inboxProps}
        onClose={() => setOpenInboxHistory(null)}
      />
    </AppShell.Header>
  );
}

type WorkspaceTab = {
  key: string;
  label: string;
  to: string;
  state?: unknown;
  active: boolean;
};

function MobileWorkspaceTabs({ tabs }: { tabs: WorkspaceTab[] }) {
  const rootRef = useRef<HTMLElement | null>(null);
  const controlRefs = useRef<Record<string, HTMLElement | null>>({});
  // React Router recreates the merged ref of every Link on each render, so the
  // refs are collected without state updates; the measurement effect re-renders
  // once the elements of the current tab set are attached.
  const tabKeys = tabs.map((tab) => tab.key).join("\u0000");
  const [measuredKeys, setMeasuredKeys] = useState<string | null>(null);
  useLayoutEffect(() => {
    setMeasuredKeys(tabKeys);
  }, [tabKeys]);
  const measured = measuredKeys === tabKeys;
  const activeKey = tabs.find((tab) => tab.active)?.key || tabs[0]?.key || "";

  return (
    <Box component="nav" aria-label="Workspace view" className="mobile-workspace-tabs" ref={rootRef}>
      {tabs.map((tab) => (
        <Button
          key={tab.key}
          component={Link}
          ref={(node: HTMLElement | null) => {
            controlRefs.current[tab.key] = node;
          }}
          aria-current={tab.active ? "page" : undefined}
          className="mobile-workspace-tab"
          data-active={tab.active ? "" : undefined}
          to={tab.to}
          state={tab.state}
          variant="subtle"
        >
          {tab.label}
        </Button>
      ))}
      <FloatingIndicator
        className="mobile-workspace-tab-indicator"
        target={measured ? controlRefs.current[activeKey] || null : null}
        parent={measured ? rootRef.current : null}
      />
    </Box>
  );
}
