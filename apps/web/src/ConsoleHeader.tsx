import { Link } from "react-router";
import { ActionIcon, AppShell, Box, Button, Group, Menu, Title } from "@mantine/core";
import { IconArrowLeft, IconBell, IconLayoutDashboard, IconUserCircle } from "@tabler/icons-react";
import { CurrentUser, OpencodeProject, ProjectResource, SessionResource } from "./api";
import { NotificationHistoryItem, PendingPermission, PendingQuestion, SessionProjectInfo } from "./store";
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
        <Group gap="xs" className="topbar-actions">
          <NavbarInboxPopover
            count={pendingInteractionCount}
            questions={questions}
            permissions={permissions}
            projectResources={projectResources}
            answeringQuestionId={answeringQuestionId}
            approvingPermissionAction={approvingPermissionAction}
            opencodeProjects={opencodeProjects}
            sessionProjectIndex={sessionProjectIndex}
            onRespondQuestion={onRespondQuestion}
            onRejectQuestion={onRejectQuestion}
            onRespondPermission={onRespondPermission}
            compact={mobile}
          />
          <NavbarSharedPopover
            ownedProjects={ownedProjects}
            ownedSessions={ownedSessions}
            deviceNames={deviceNames}
            projects={sharedProjects}
            sessions={sharedSessions}
            onManageProject={onManageSharedProject}
            onManageSession={onManageSharedSession}
            onOpenProject={onOpenSharedProject}
            onOpenSession={onOpenSharedSession}
            compact={mobile}
          />
          {desktopPermission === "default" && (
            mobile ? <ActionIcon aria-label="Enable notifications" className="navbar-icon-button" color="green" variant="light" onClick={onRequestNotifications}><IconBell size={20} stroke={2.2} /></ActionIcon> : <Button variant="light" onClick={onRequestNotifications}>Enable notifications</Button>
          )}
          {desktopPermission === "granted" && <NavbarNotificationsPopover notifications={notificationHistory} unreadCount={notificationUnreadCount} onClear={onClearNotifications} onOpen={onOpenNotifications} compact={mobile} />}
          {currentUser?.role === "admin" && (mobile ? <ActionIcon aria-label="Admin" className="navbar-icon-button" component={Link} to="/admin" variant="light"><IconLayoutDashboard size={20} stroke={2.2} /></ActionIcon> : <Button component={Link} to="/admin" variant="light">后台管理</Button>)}
          {currentUser && (
            <Menu position="bottom-end" shadow="md" width={200}>
              <Menu.Target>
                {mobile ? <ActionIcon aria-label={`User menu ${currentUser.username}`} className="navbar-icon-button" variant="light"><IconUserCircle size={22} stroke={2.1} /></ActionIcon> : <Button variant="light" rightSection={<span aria-hidden="true">▾</span>}>{currentUser.username}</Button>}
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item onClick={onSettings}>Settings</Menu.Item>
                <Menu.Item onClick={onChangePassword}>Change password</Menu.Item>
                <Menu.Item color="red" onClick={onLogout}>Logout</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
        </Group>
      </Box>
    </AppShell.Header>
  );
}
