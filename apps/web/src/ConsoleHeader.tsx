import { Link, useLocation } from "react-router";
import { ActionIcon, AppShell, Box, Button, Group, Menu, Title } from "@mantine/core";
import { deviceListPath, deviceListRecentPath, isDeviceListRecentSearch, recentSessionsPath, projectListPath, parseRoute } from "./routes";
import { useDisclosure } from "@mantine/hooks";
import { IconArrowLeft, IconBell, IconLayoutDashboard, IconLock, IconLogout, IconMenu2, IconSettings } from "@tabler/icons-react";
import { CurrentUser, OpencodeProject, ProjectResource, SessionResource, type PiApprovalDecision } from "./api";
import { InboxHistoryItem, NotificationHistoryItem, PendingPermission, PendingPiApproval, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, NavbarInboxPopover, PermissionResponse } from "./NavbarInbox";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { NavbarNotificationsPopover } from "./NavbarNotifications";
import { NavbarSharedPopover } from "./NavbarShared";
import { BrowserNotificationPermission } from "./useNotifications";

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
  ownedProjects,
  ownedSessions,
  sharedProjects,
  sharedSessions,
  notificationHistory,
  inboxHistory,
  notificationUnreadCount,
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
  notificationHistory: NotificationHistoryItem[];
  inboxHistory: InboxHistoryItem[];
  notificationUnreadCount: number;
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  sharedProjects: ProjectResource[];
  sharedSessions: SessionResource[];
}) {
  const [menuOpened, menuHandlers] = useDisclosure(false);
  const location = useLocation();
  const showMobileBack = mobile && mobileBackVisible;
  const headerTitle = mobile ? mobileTitle : "Code Mirror";
  const route = parseRoute(location.pathname);
  const workspaceTabsRoute = mobile && route && (route.name === "devices" || route.name === "recentSessions" || route.name === "projects") ? route : null;
  const devicesRecentTab = route?.name === "devices" && isDeviceListRecentSearch(location.search);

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
        {workspaceTabsRoute && <Box component="nav" aria-label="Workspace view" className="mobile-workspace-tabs">
          {workspaceTabsRoute.name === "devices" ? (
            <>
              <Button component={Link} aria-current={devicesRecentTab ? "page" : undefined} variant={devicesRecentTab ? "filled" : "light"} to={deviceListRecentPath} state={{ showDeviceList: true }}>Recent</Button>
              <Button component={Link} aria-current={devicesRecentTab ? undefined : "page"} variant={devicesRecentTab ? "light" : "filled"} to={deviceListPath} state={{ showDeviceList: true }}>Devices</Button>
            </>
          ) : (
            <>
              <Button component={Link} aria-current={workspaceTabsRoute.name === "recentSessions" ? "page" : undefined} variant={workspaceTabsRoute.name === "recentSessions" ? "filled" : "light"} to={recentSessionsPath(workspaceTabsRoute.deviceId)} state={workspaceTabsRoute.name === "projects" ? { returnTo: location.pathname } : location.state}>Recent</Button>
              <Button component={Link} aria-current={workspaceTabsRoute.name === "projects" ? "page" : undefined} variant={workspaceTabsRoute.name === "projects" ? "filled" : "light"} to={projectListPath(workspaceTabsRoute.deviceId)}>Projects</Button>
            </>
          )}
        </Box>}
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
    </AppShell.Header>
  );
}
