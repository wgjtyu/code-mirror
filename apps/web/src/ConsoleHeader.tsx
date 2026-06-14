import { Link } from "react-router";
import { AppShell, Badge, Box, Button, Group, Menu, Text, Title } from "@mantine/core";
import { CurrentUser, ProjectResource, SessionResource } from "./api";
import { PendingPermission, PendingQuestion } from "./store";
import { NavbarInboxPopover, PermissionResponse } from "./NavbarInbox";
import { NavbarSharedPopover } from "./NavbarShared";
import { BrowserNotificationPermission } from "./useNotifications";

export function ConsoleHeader({
  answeringQuestionId,
  approvingPermissionId,
  currentUser,
  desktopPermission,
  deviceNames,
  onChangePassword,
  onLogout,
  onRejectQuestion,
  onRequestNotifications,
  onOpenSharedProject,
  onOpenSharedSession,
  onManageSharedProject,
  onManageSharedSession,
  onRespondPermission,
  onRespondQuestion,
  onSettings,
  pendingInteractionCount,
  permissions,
  questions,
  ownedProjects,
  ownedSessions,
  sharedProjects,
  sharedSessions,
}: {
  answeringQuestionId: string;
  approvingPermissionId: string;
  currentUser: CurrentUser | null;
  desktopPermission: BrowserNotificationPermission;
  deviceNames: Record<string, string>;
  onChangePassword: () => void;
  onLogout: () => void;
  onManageSharedProject: (project: ProjectResource) => void;
  onManageSharedSession: (session: SessionResource) => void;
  onOpenSharedProject: (project: ProjectResource) => void;
  onOpenSharedSession: (session: SessionResource) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRequestNotifications: () => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onSettings: () => void;
  pendingInteractionCount: number;
  permissions: PendingPermission[];
  questions: PendingQuestion[];
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  sharedProjects: ProjectResource[];
  sharedSessions: SessionResource[];
}) {
  return (
    <AppShell.Header className="app-navbar">
      <Box className="app-navbar-inner">
        <Box className="navbar-brand">
          <Text className="eyebrow" mb={2}>Code Mirror</Text>
          <Title order={1} className="navbar-title">Remote work console</Title>
        </Box>
        <Group gap="xs" className="topbar-actions">
          <NavbarInboxPopover
            count={pendingInteractionCount}
            questions={questions}
            permissions={permissions}
            answeringQuestionId={answeringQuestionId}
            approvingPermissionId={approvingPermissionId}
            onRespondQuestion={onRespondQuestion}
            onRejectQuestion={onRejectQuestion}
            onRespondPermission={onRespondPermission}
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
          />
          {desktopPermission === "default" && (
            <Button variant="light" onClick={onRequestNotifications}>Enable notifications</Button>
          )}
          {desktopPermission === "granted" && <Badge color="green" variant="light">notifications on</Badge>}
          {currentUser?.role === "admin" && <Button component={Link} to="/admin" variant="light">后台管理</Button>}
          {currentUser && (
            <Menu position="bottom-end" shadow="md" width={200}>
              <Menu.Target>
                <Button variant="light" rightSection={<span aria-hidden="true">▾</span>}>{currentUser.username}</Button>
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
