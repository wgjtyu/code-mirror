import { FormEvent, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  Alert,
  AppShell,
  Badge,
  Box,
  Burger,
  Button,
  Card,
  Code,
  Group,
  Loader,
  Modal,
  PasswordInput,
  ScrollArea,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  AdminUser,
  CurrentUser,
  createAdminUser,
  disableAdminUser,
  enableAdminUser,
  listAdminUsers,
  me,
  resetAdminUserPassword,
  updateAdminUser,
} from "./api";

type AuthState = "checking" | "anonymous" | "forbidden" | "authenticated";
type UserRole = AdminUser["role"];

export function AdminPage() {
  const [auth, setAuth] = useState<AuthState>("checking");
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState("");
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [activeUserId, setActiveUserId] = useState("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<UserRole>("member");
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetError, setResetError] = useState("");
  const [editTarget, setEditTarget] = useState<AdminUser | null>(null);
  const [editUsername, setEditUsername] = useState("");
  const [editRole, setEditRole] = useState<UserRole>("member");
  const [editError, setEditError] = useState("");
  const [disableTarget, setDisableTarget] = useState<AdminUser | null>(null);

  const activeUsers = useMemo(() => users.filter((user) => !user.disabled).length, [users]);
  const adminUsers = useMemo(() => users.filter((user) => user.role === "admin" && !user.disabled).length, [users]);

  useEffect(() => {
    me()
      .then((user) => {
        setCurrentUser(user);
        if (user.role !== "admin") {
          setAuth("forbidden");
          return;
        }
        setAuth("authenticated");
        void refreshUsers();
      })
      .catch(() => setAuth("anonymous"));
  }, []);

  async function refreshUsers() {
    setLoadingUsers(true);
    setError("");
    try {
      const data = await listAdminUsers();
      setUsers(data.users);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingUsers(false);
    }
  }

  async function submitCreateUser(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!newUsername.trim()) {
      setError("Username is required.");
      return;
    }
    if (newPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setCreatingUser(true);
    try {
      await createAdminUser(newUsername.trim(), newPassword, newRole);
      notifications.show({ title: "User created", message: `${newUsername.trim()} can now sign in.`, color: "green" });
      setNewUsername("");
      setNewPassword("");
      setNewRole("member");
      await refreshUsers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreatingUser(false);
    }
  }

  function openResetPassword(user: AdminUser) {
    setResetTarget(user);
    setResetPassword("");
    setResetConfirm("");
    setResetError("");
  }

  function openEditUser(user: AdminUser) {
    setEditTarget(user);
    setEditUsername(user.username);
    setEditRole(user.role);
    setEditError("");
  }

  async function submitEditUser(event: FormEvent) {
    event.preventDefault();
    if (!editTarget) return;
    setEditError("");
    if (!editUsername.trim()) {
      setEditError("Username is required.");
      return;
    }
    setActiveUserId(editTarget.id);
    try {
      await updateAdminUser(editTarget.id, { username: editUsername.trim(), role: editRole });
      notifications.show({ title: "User updated", message: `${editUsername.trim()} was updated.`, color: "green" });
      setEditTarget(null);
      await refreshUsers();
    } catch (err) {
      setEditError(errorMessage(err));
    } finally {
      setActiveUserId("");
    }
  }

  async function submitResetPassword(event: FormEvent) {
    event.preventDefault();
    if (!resetTarget) return;
    setResetError("");
    if (resetPassword.length < 8) {
      setResetError("Password must be at least 8 characters.");
      return;
    }
    if (resetPassword !== resetConfirm) {
      setResetError("Passwords do not match.");
      return;
    }
    setActiveUserId(resetTarget.id);
    try {
      await resetAdminUserPassword(resetTarget.id, resetPassword);
      notifications.show({ title: "Password reset", message: `${resetTarget.username} must sign in again.`, color: "green" });
      setResetTarget(null);
      await refreshUsers();
    } catch (err) {
      setResetError(errorMessage(err));
    } finally {
      setActiveUserId("");
    }
  }

  async function setUserEnabled(user: AdminUser, enabled: boolean) {
    setActiveUserId(user.id);
    setError("");
    try {
      await (enabled ? enableAdminUser(user.id) : disableAdminUser(user.id));
      notifications.show({
        title: enabled ? "User enabled" : "User disabled",
        message: `${user.username} ${enabled ? "can sign in again" : "was signed out"}.`,
        color: enabled ? "green" : "orange",
      });
      if (!enabled) setDisableTarget(null);
      await refreshUsers();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveUserId("");
    }
  }

  function requestDisableUser(user: AdminUser) {
    setDisableTarget(user);
  }

  if (auth === "checking") {
    return (
      <Box className="boot-screen">
        <Loader />
        <Text c="dimmed">Checking admin access...</Text>
      </Box>
    );
  }

  if (auth === "anonymous" || auth === "forbidden") {
    return (
      <Box className="page-shell admin-denied-shell">
        <Card className="login-card" shadow="xl" padding="xl" radius="xl" withBorder>
          <Stack gap="md">
            <Text className="eyebrow">Code Mirror Admin</Text>
            <Title order={1} className="hero-title">{auth === "anonymous" ? "Sign in required" : "Admin access required"}</Title>
            <Text c="dimmed">{auth === "anonymous" ? "Return to the console and sign in before opening the admin area." : "Your current account cannot manage Code Mirror users."}</Text>
            <Group>
              <Button component={Link} to="/">Return to console</Button>
            </Group>
          </Stack>
        </Card>
      </Box>
    );
  }

  return (
    <AppShell
      header={{ height: 64 }}
      navbar={{ width: 252, breakpoint: "sm", collapsed: { mobile: !mobileNavOpen } }}
      className="page-shell admin-shell"
    >
      <Modal opened={Boolean(resetTarget)} onClose={() => setResetTarget(null)} title={`Reset ${resetTarget?.username || "user"} password`} centered>
        <form onSubmit={submitResetPassword}>
          <Stack gap="md">
            <PasswordInput label="New password" value={resetPassword} onChange={(event) => setResetPassword(event.currentTarget.value)} autoComplete="new-password" />
            <PasswordInput label="Confirm password" value={resetConfirm} onChange={(event) => setResetConfirm(event.currentTarget.value)} autoComplete="new-password" />
            {resetError && <Alert color="red" title="Reset failed">{resetError}</Alert>}
            <Group justify="flex-end" gap="xs">
              <Button variant="light" onClick={() => setResetTarget(null)}>Cancel</Button>
              <Button type="submit" loading={activeUserId === resetTarget?.id}>Reset password</Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      <Modal opened={Boolean(editTarget)} onClose={() => setEditTarget(null)} title={`Edit ${editTarget?.username || "user"}`} centered>
        <form onSubmit={submitEditUser}>
          <Stack gap="md">
            <TextInput label="Username" value={editUsername} onChange={(event) => setEditUsername(event.currentTarget.value)} />
            <Select
              label="Role"
              value={editRole}
              onChange={(value) => setEditRole((value || "member") as UserRole)}
              data={[{ value: "member", label: "Member" }, { value: "admin", label: "Admin" }]}
              allowDeselect={false}
            />
            {editError && <Alert color="red" title="Update failed">{editError}</Alert>}
            <Group justify="flex-end" gap="xs">
              <Button variant="light" onClick={() => setEditTarget(null)}>Cancel</Button>
              <Button type="submit" loading={activeUserId === editTarget?.id}>Save changes</Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      <Modal opened={Boolean(disableTarget)} onClose={() => setDisableTarget(null)} title="Disable user" centered>
        <Stack gap="md">
          <Text c="dimmed">
            Disable <strong>{disableTarget?.username}</strong>? This will clear active sessions and prevent this user from signing in.
          </Text>
          <Group justify="flex-end" gap="xs">
            <Button variant="light" onClick={() => setDisableTarget(null)}>Cancel</Button>
            <Button color="orange" loading={activeUserId === disableTarget?.id} onClick={() => disableTarget && setUserEnabled(disableTarget, false)}>Disable user</Button>
          </Group>
        </Stack>
      </Modal>

      <AppShell.Header className="admin-header">
        <Group h="100%" px="lg" justify="space-between" wrap="nowrap">
          <Group gap="sm" wrap="nowrap">
            <Burger opened={mobileNavOpen} onClick={() => setMobileNavOpen((open) => !open)} hiddenFrom="sm" size="sm" />
            <Box>
              <Text className="eyebrow" mb={2}>Code Mirror</Text>
              <Title order={1} className="admin-header-title">后台管理</Title>
            </Box>
          </Group>
          <Group gap="xs" wrap="nowrap">
            {currentUser && <Badge color="blue" variant="light">{currentUser.username}</Badge>}
            <Button component={Link} to="/" variant="light">返回控制台</Button>
          </Group>
        </Group>
      </AppShell.Header>

      <AppShell.Navbar className="admin-navbar" p="md">
        <Stack gap="md">
          <Box>
            <Text className="eyebrow">Management</Text>
            <Title order={2} size="h4">控制面板</Title>
          </Box>
          <Button variant="filled" justify="flex-start">用户管理</Button>
          <Button variant="subtle" justify="flex-start" disabled>设备管理</Button>
          <Button variant="subtle" justify="flex-start" disabled>审计日志</Button>
        </Stack>
      </AppShell.Navbar>

      <AppShell.Main className="admin-main">
        <Stack gap="lg" className="admin-main-inner">
          {error && <Alert color="red" title="Request failed">{error}</Alert>}

          <Box className="admin-hero">
            <Box>
              <Text className="eyebrow">Users</Text>
              <Title order={2}>用户管理</Title>
              <Text c="dimmed" mt={6}>Create accounts, reset passwords, and suspend access from one place.</Text>
            </Box>
            <Group gap="sm">
              <StatPill label="total" value={users.length} />
              <StatPill label="active" value={activeUsers} />
              <StatPill label="admins" value={adminUsers} />
              <Button variant="light" onClick={refreshUsers} loading={loadingUsers}>Refresh</Button>
            </Group>
          </Box>

          <Box className="admin-content-grid">
            <Card className="admin-card" shadow="sm" padding="lg" radius="xl" withBorder>
              <Title order={3} size="h4" mb="md">Create user</Title>
              <form onSubmit={submitCreateUser}>
                <Stack gap="md">
                  <TextInput label="Username" value={newUsername} onChange={(event) => setNewUsername(event.currentTarget.value)} placeholder="alice" />
                  <PasswordInput label="Initial password" value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} autoComplete="new-password" />
                  <Select
                    label="Role"
                    value={newRole}
                    onChange={(value) => setNewRole((value || "member") as UserRole)}
                    data={[{ value: "member", label: "Member" }, { value: "admin", label: "Admin" }]}
                    allowDeselect={false}
                  />
                  <Button type="submit" loading={creatingUser}>Create user</Button>
                </Stack>
              </form>
            </Card>

            <Card className="admin-card admin-table-card" shadow="sm" padding="lg" radius="xl" withBorder>
              <Group justify="space-between" mb="md">
                <Title order={3} size="h4">Accounts</Title>
                {loadingUsers && <Loader size="sm" />}
              </Group>
              <div className="admin-desktop-users">
                <ScrollArea>
                  <Table verticalSpacing="sm" highlightOnHover>
                    <Table.Thead>
                      <Table.Tr>
                        <Table.Th>User</Table.Th>
                        <Table.Th>Role</Table.Th>
                        <Table.Th>Status</Table.Th>
                        <Table.Th>Created</Table.Th>
                        <Table.Th>Actions</Table.Th>
                      </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                      {users.map((user) => (
                        <Table.Tr key={user.id} className={user.disabled ? "admin-user-row disabled" : "admin-user-row"}>
                          <Table.Td>
                            <Stack gap={2}>
                              <Text fw={800}>{user.username}</Text>
                              <Code className="wrap-code">{user.id}</Code>
                            </Stack>
                          </Table.Td>
                          <Table.Td><Badge color={user.role === "admin" ? "blue" : "gray"} variant="light">{user.role}</Badge></Table.Td>
                          <Table.Td><Badge color={user.disabled ? "red" : "green"} variant="light">{user.disabled ? "disabled" : "active"}</Badge></Table.Td>
                          <Table.Td><Text size="sm" c="dimmed">{formatDate(user.createdAt)}</Text></Table.Td>
                          <Table.Td><UserActions user={user} activeUserId={activeUserId} onEdit={openEditUser} onReset={openResetPassword} onDisable={requestDisableUser} onSetEnabled={setUserEnabled} /></Table.Td>
                        </Table.Tr>
                      ))}
                      {users.length === 0 && !loadingUsers && (
                        <Table.Tr>
                          <Table.Td colSpan={5}>
                            <div className="empty-state compact">
                              <strong>No users found</strong>
                              <span>Create the first managed account.</span>
                            </div>
                          </Table.Td>
                        </Table.Tr>
                      )}
                    </Table.Tbody>
                  </Table>
                </ScrollArea>
              </div>
              <Stack gap="sm" className="admin-mobile-users">
                {users.map((user) => (
                  <Card key={user.id} className={user.disabled ? "admin-user-card disabled" : "admin-user-card"} withBorder>
                    <Stack gap="sm">
                      <Group justify="space-between" align="flex-start" gap="xs" wrap="nowrap">
                        <Box>
                          <Text fw={900}>{user.username}</Text>
                          <Code className="wrap-code">{user.id}</Code>
                        </Box>
                        <Group gap={6} wrap="nowrap">
                          <Badge color={user.role === "admin" ? "blue" : "gray"} variant="light">{user.role}</Badge>
                          <Badge color={user.disabled ? "red" : "green"} variant="light">{user.disabled ? "disabled" : "active"}</Badge>
                        </Group>
                      </Group>
                      <Text size="sm" c="dimmed">Created {formatDate(user.createdAt)}</Text>
                      <UserActions user={user} activeUserId={activeUserId} onEdit={openEditUser} onReset={openResetPassword} onDisable={requestDisableUser} onSetEnabled={setUserEnabled} fullWidth />
                    </Stack>
                  </Card>
                ))}
                {users.length === 0 && !loadingUsers && (
                  <div className="empty-state compact">
                    <strong>No users found</strong>
                    <span>Create the first managed account.</span>
                  </div>
                )}
              </Stack>
            </Card>
          </Box>
        </Stack>
      </AppShell.Main>
    </AppShell>
  );
}

function StatPill({ label, value }: { label: string; value: number }) {
  return (
    <div className="admin-stat-pill">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function UserActions({
  user,
  activeUserId,
  onEdit,
  onReset,
  onDisable,
  onSetEnabled,
  fullWidth = false,
}: {
  user: AdminUser;
  activeUserId: string;
  onEdit: (user: AdminUser) => void;
  onReset: (user: AdminUser) => void;
  onDisable: (user: AdminUser) => void;
  onSetEnabled: (user: AdminUser, enabled: boolean) => void;
  fullWidth?: boolean;
}) {
  return (
    <Group gap="xs" wrap="nowrap" className={fullWidth ? "admin-user-actions full" : "admin-user-actions"}>
      <Button size="xs" variant="light" onClick={() => onEdit(user)} loading={activeUserId === user.id}>Edit</Button>
      <Button size="xs" variant="light" onClick={() => onReset(user)} loading={activeUserId === user.id}>Reset</Button>
      {user.disabled ? (
        <Button size="xs" color="green" variant="light" onClick={() => onSetEnabled(user, true)} loading={activeUserId === user.id}>Enable</Button>
      ) : (
        <Button size="xs" color="orange" variant="light" onClick={() => onDisable(user)} loading={activeUserId === user.id}>Disable</Button>
      )}
    </Group>
  );
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
