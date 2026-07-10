import { useState } from "react";
import { Link } from "react-router";
import { ActionIcon, AppShell, Box, Button, Group, Menu, Title } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { IconArrowLeft, IconBell, IconLayoutDashboard, IconLock, IconLogout, IconMenu2, IconSettings } from "@tabler/icons-react";
import { CurrentUser, OpencodeProject, ProjectResource, SessionResource } from "./api";
import { InboxHistoryItem, NotificationHistoryItem, PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, NavbarInboxContent, NavbarInboxPopover, PermissionResponse } from "./NavbarInbox";
import { NavbarNotificationsContent, NavbarNotificationsPopover } from "./NavbarNotifications";
import { NavbarSharedContent, NavbarSharedPopover } from "./NavbarShared";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { BrowserNotificationPermission } from "./useNotifications";

type MobilePanel = "inbox" | "shares" | "notifications" | null;

export function ConsoleHeader({
  answeringQuestionId,
  approvingPermissionAction,
  currentUser,
  desktopPermission,
  deviceNames,
  onChangePassword,
  onClearNotifications,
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
  onRespondQuestion,
  onSettings,
  onMobileBack,
  mobileBackVisible = false,
  mobileTitle = "Code Mirror",
  mobile = false,
  pendingInteractionCount,
  permissions,
  projectResources,
  questions,
  opencodeProjects,
  sessionProjectIndex,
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
  currentUser: CurrentUser | null;
  desktopPermission: BrowserNotificationPermission;
  deviceNames: Record<string, string>;
  onChangePassword: () => void;
  onClearNotifications: () => void;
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
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onSettings: () => void;
  onMobileBack?: () => void;
  mobileBackVisible?: boolean;
  mobileTitle?: string;
  mobile?: boolean;
  pendingInteractionCount: number;
  permissions: PendingPermission[];
  projectResources: ProjectResource[];
  questions: PendingQuestion[];
  opencodeProjects: OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  notificationHistory: NotificationHistoryItem[];
  inboxHistory: InboxHistoryItem[];
  notificationUnreadCount: number;
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  sharedProjects: ProjectResource[];
  sharedSessions: SessionResource[];
}) {
  const [menuOpened, menuHandlers] = useDisclosure(false);
  const [activePanel, setActivePanel] = useState<MobilePanel>(null);

  const openMobilePanel = (panel: Exclude<MobilePanel, null>) => {
    menuHandlers.close();
    if (panel === "notifications") onOpenNotifications();
    setActivePanel(panel);
  };

  const closePanel = () => setActivePanel(null);

  const inboxProps = {
    count: pendingInteractionCount,
    questions,
    permissions,
    inboxHistory,
    projectResources,
    answeringQuestionId,
    approvingPermissionAction,
    opencodeProjects,
    sessionProjectIndex,
    onRespondQuestion: onRespondQuestion,
    onRejectQuestion: onRejectQuestion,
    onRespondPermission: onRespondPermission,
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
    onOpen: onOpenNotifications,
    onOpenNotification,
  };

  return (
    <AppShell.Header className="app-navbar">
      <Box className="app-navbar-inner">
        <Box className="navbar-brand">
          {mobile && mobileBackVisible && (
            <ActionIcon aria-label="Back" className="mobile-back-button" color="blue" variant="light" onClick={onMobileBack}>
              <IconArrowLeft size={20} stroke={2.3} />
            </ActionIcon>
          )}
          <Title order={1} className="navbar-title">{mobile ? mobileTitle : "Code Mirror"}</Title>
        </Box>
        {mobile ? (
          <>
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
                      fullWidth
                      justify="space-between"
                      className={pendingInteractionCount > 0 ? "navbar-inbox-button active" : "navbar-inbox-button"}
                      variant={pendingInteractionCount > 0 ? "filled" : "light"}
                      color={pendingInteractionCount > 0 ? "orange" : "blue"}
                      onClick={() => openMobilePanel("inbox")}
                    >
                      <span>Inbox ({pendingInteractionCount})</span>
                    </Button>
                    <Button
                      fullWidth
                      justify="space-between"
                      className="navbar-shared-button"
                      variant={(sharedProjects.length + sharedSessions.length) > 0 ? "filled" : "light"}
                      color={(sharedProjects.length + sharedSessions.length) > 0 ? "cyan" : "blue"}
                      onClick={() => openMobilePanel("shares")}
                    >
                      <span>Shares ({(sharedProjects.length + sharedSessions.length)})</span>
                    </Button>
                    {desktopPermission === "default" && (
                      <Button fullWidth justify="flex-start" leftSection={<IconBell size={18} stroke={2.1} />} variant="light" onClick={() => { menuHandlers.close(); onRequestNotifications(); }}>
                        Enable notifications
                      </Button>
                    )}
                    {desktopPermission === "granted" && (
                      <Button
                        fullWidth
                        justify="space-between"
                        variant="light"
                        color={notificationUnreadCount > 0 ? "orange" : "green"}
                        onClick={() => openMobilePanel("notifications")}
                      >
                        <span>Notifications ({notificationUnreadCount > 0 ? notificationUnreadCount : notificationHistory.length})</span>
                      </Button>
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
            <MobileBottomSheet opened={activePanel === "inbox"} onClose={closePanel} title="Inbox" subtitle={`${pendingInteractionCount} pending`}>
              <NavbarInboxContent {...inboxProps} />
            </MobileBottomSheet>
            <MobileBottomSheet opened={activePanel === "shares"} onClose={closePanel} title="Shares" subtitle="With me / By me">
              <NavbarSharedContent {...sharedProps} onItemActivated={closePanel} />
            </MobileBottomSheet>
            <MobileBottomSheet
              opened={activePanel === "notifications"}
              onClose={closePanel}
              title={`Notifications (${notificationHistory.length})`}
              subtitle="Latest local notification history"
              headerExtra={<Button size="xs" variant="light" disabled={notificationHistory.length === 0} onClick={onClearNotifications}>Clear</Button>}
            >
              <NavbarNotificationsContent {...notificationProps} onItemActivated={closePanel} showHeader={false} />
            </MobileBottomSheet>
          </>
        ) : (
          <Group gap="xs" className="topbar-actions">
            <NavbarInboxPopover {...inboxProps} />
            <NavbarSharedPopover {...sharedProps} />
            {desktopPermission === "default" && <Button variant="light" onClick={onRequestNotifications}>Enable notifications</Button>}
            {desktopPermission === "granted" && <NavbarNotificationsPopover {...notificationProps} />}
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
