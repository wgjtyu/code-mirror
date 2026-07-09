import { Link } from "react-router";
import { ActionIcon, AppShell, Box, Button, Group, Menu, Title } from "@mantine/core";
import { IconArrowLeft, IconBell, IconLayoutDashboard, IconLock, IconLogout, IconMenu2, IconSettings } from "@tabler/icons-react";
import { CurrentUser, OpencodeProject, ProjectResource, SessionResource } from "./api";
import { InboxHistoryItem, NotificationHistoryItem, PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, NavbarInboxPopover, PermissionResponse } from "./NavbarInbox";
import { NavbarNotificationsPopover } from "./NavbarNotifications";
import { NavbarSharedPopover } from "./NavbarShared";
import { BrowserNotificationPermission } from "./useNotifications";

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
          <Group gap="xs" className="topbar-actions mobile-topbar-actions">
            <Menu position="bottom-end" shadow="xl" width={280} closeOnItemClick={false} withinPortal>
              <Menu.Target>
                <ActionIcon aria-label="Open menu" className="mobile-header-menu-button" color="blue" variant="light">
                  <IconMenu2 size={22} stroke={2.3} />
                  {(pendingInteractionCount + notificationUnreadCount) > 0 && <span className="mobile-header-menu-badge" aria-hidden="true" />}
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown className="mobile-header-menu-dropdown">
                <Box className="mobile-header-menu-popovers">
                  <NavbarInboxPopover count={pendingInteractionCount} questions={questions} permissions={permissions} inboxHistory={inboxHistory} projectResources={projectResources} answeringQuestionId={answeringQuestionId} approvingPermissionAction={approvingPermissionAction} opencodeProjects={opencodeProjects} sessionProjectIndex={sessionProjectIndex} onRespondQuestion={onRespondQuestion} onRejectQuestion={onRejectQuestion} onRespondPermission={onRespondPermission} />
                  <NavbarSharedPopover ownedProjects={ownedProjects} ownedSessions={ownedSessions} deviceNames={deviceNames} projects={sharedProjects} sessions={sharedSessions} onManageProject={onManageSharedProject} onManageSession={onManageSharedSession} onOpenProject={onOpenSharedProject} onOpenSession={onOpenSharedSession} />
                  {desktopPermission === "default" && <Button fullWidth justify="flex-start" leftSection={<IconBell size={18} stroke={2.1} />} variant="light" onClick={onRequestNotifications}>Enable notifications</Button>}
                  {desktopPermission === "granted" && <NavbarNotificationsPopover notifications={notificationHistory} unreadCount={notificationUnreadCount} onClear={onClearNotifications} onOpen={onOpenNotifications} onOpenNotification={onOpenNotification} />}
                  {currentUser?.role === "admin" && <Button component={Link} fullWidth justify="flex-start" leftSection={<IconLayoutDashboard size={18} stroke={2.1} />} to="/admin" variant="light">Admin</Button>}
                </Box>
                {currentUser && (
                  <>
                    <Menu.Divider />
                    <Menu.Label>{currentUser.username}</Menu.Label>
                    <Menu.Item leftSection={<IconSettings size={17} stroke={2.1} />} onClick={onSettings}>Settings</Menu.Item>
                    <Menu.Item leftSection={<IconLock size={17} stroke={2.1} />} onClick={onChangePassword}>Change password</Menu.Item>
                    <Menu.Item color="red" leftSection={<IconLogout size={17} stroke={2.1} />} onClick={onLogout}>Logout</Menu.Item>
                  </>
                )}
              </Menu.Dropdown>
            </Menu>
          </Group>
        ) : (
          <Group gap="xs" className="topbar-actions">
            <NavbarInboxPopover count={pendingInteractionCount} questions={questions} permissions={permissions} inboxHistory={inboxHistory} projectResources={projectResources} answeringQuestionId={answeringQuestionId} approvingPermissionAction={approvingPermissionAction} opencodeProjects={opencodeProjects} sessionProjectIndex={sessionProjectIndex} onRespondQuestion={onRespondQuestion} onRejectQuestion={onRejectQuestion} onRespondPermission={onRespondPermission} />
            <NavbarSharedPopover ownedProjects={ownedProjects} ownedSessions={ownedSessions} deviceNames={deviceNames} projects={sharedProjects} sessions={sharedSessions} onManageProject={onManageSharedProject} onManageSession={onManageSharedSession} onOpenProject={onOpenSharedProject} onOpenSession={onOpenSharedSession} />
            {desktopPermission === "default" && <Button variant="light" onClick={onRequestNotifications}>Enable notifications</Button>}
            {desktopPermission === "granted" && <NavbarNotificationsPopover notifications={notificationHistory} unreadCount={notificationUnreadCount} onClear={onClearNotifications} onOpen={onOpenNotifications} onOpenNotification={onOpenNotification} />}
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
