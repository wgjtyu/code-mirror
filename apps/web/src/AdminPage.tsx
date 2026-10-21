import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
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
  NumberInput,
  PasswordInput,
  ScrollArea,
  Select,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  AdminUser,
  DirectSettings,
  RegistrationInvite,
  RegistrationSettings,
  createAdminInvite,
  createAdminUser,
  deleteAdminInvite,
  disableAdminUser,
  disableAdminInvite,
  enableAdminUser,
  enableAdminInvite,
  getAdminDirectSettings,
  getAdminRegistrationSettings,
  listAdminInvites,
  listAdminUsers,
  resetAdminUserPassword,
  updateAdminDirectSettings,
  updateAdminRegistrationSettings,
  updateAdminUser,
} from "./api";
import { useAuth } from "./auth";
import { AdminUserDetailModal } from "./AdminUserDetailModal";

type UserRole = AdminUser["role"];

// STUN 列表编辑器需要稳定的行标识，否则删除中间一行时输入框焦点会错位。
type STUNRow = { id: number; value: string };

export function AdminPage() {
  const { currentUser } = useAuth();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [registrationSettings, setRegistrationSettings] = useState<RegistrationSettings>({ enabled: false, requireInvite: false });
  const [invites, setInvites] = useState<RegistrationInvite[]>([]);
  const [error, setError] = useState("");
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [loadingInvites, setLoadingInvites] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [activeInviteId, setActiveInviteId] = useState("");
  const [activeUserId, setActiveUserId] = useState("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<UserRole>("member");
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");
  const [resetError, setResetError] = useState("");
  const [editTarget, setEditTarget] = useState<AdminUser | null>(null);
  const [editUsername, setEditUsername] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editRole, setEditRole] = useState<UserRole>("member");
  const [editError, setEditError] = useState("");
  const [disableTarget, setDisableTarget] = useState<AdminUser | null>(null);
  const [detailTarget, setDetailTarget] = useState<AdminUser | null>(null);
  const [newInviteNote, setNewInviteNote] = useState("");
  const [newInviteMaxUses, setNewInviteMaxUses] = useState<number | string>(1);
  const [newInviteExpiresAt, setNewInviteExpiresAt] = useState("");
  const [createdInviteCode, setCreatedInviteCode] = useState("");
  const [directSettings, setDirectSettings] = useState<DirectSettings | null>(null);
  const [directRows, setDirectRows] = useState<STUNRow[]>([]);
  const [loadingDirect, setLoadingDirect] = useState(false);
  const [savingDirect, setSavingDirect] = useState(false);
  const directRowSeq = useRef(0);

  const activeUsers = useMemo(() => users.filter((user) => !user.disabled).length, [users]);
  const adminUsers = useMemo(() => users.filter((user) => user.role === "admin" && !user.disabled).length, [users]);

  useEffect(() => {
    void refreshUsers();
    void refreshRegistration();
    void refreshDirect();
  }, []);

  async function refreshUsers() {
    setLoadingUsers(true);
    setError("");
    try {
      const data = await listAdminUsers();
      setUsers(data.users ?? []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingUsers(false);
    }
  }

  async function refreshRegistration() {
    setLoadingInvites(true);
    setError("");
    try {
      const [settings, inviteData] = await Promise.all([getAdminRegistrationSettings(), listAdminInvites()]);
      setRegistrationSettings(settings);
      setInvites(inviteData.invites ?? []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingInvites(false);
    }
  }

  async function updateRegistrationSetting(payload: Partial<RegistrationSettings>) {
    setError("");
    try {
      const settings = await updateAdminRegistrationSettings(payload);
      setRegistrationSettings(settings);
      notifications.show({ title: "Registration updated", message: "Registration settings were saved.", color: "green" });
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  function rowsFromURLs(urls: string[]): STUNRow[] {
    return urls.map((value) => ({ id: directRowSeq.current++, value }));
  }

  async function refreshDirect() {
    setLoadingDirect(true);
    setError("");
    try {
      const settings = await getAdminDirectSettings();
      setDirectSettings(settings);
      setDirectRows(rowsFromURLs(settings.stunUrls));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingDirect(false);
    }
  }

  async function saveDirect(urls: string[]) {
    setSavingDirect(true);
    setError("");
    try {
      const settings = await updateAdminDirectSettings(urls);
      setDirectSettings(settings);
      setDirectRows(rowsFromURLs(settings.stunUrls));
      notifications.show({
        title: "Direct transport updated",
        message: settings.stunUrls.length > 0 ? "STUN server list saved." : "Direct transport is disabled.",
        color: "green",
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingDirect(false);
    }
  }

  async function submitCreateInvite(event: FormEvent) {
    event.preventDefault();
    setError("");
    const maxUses = Number(newInviteMaxUses) || 1;
    setCreatingInvite(true);
    try {
      const expiresAt = newInviteExpiresAt ? new Date(newInviteExpiresAt).toISOString() : undefined;
      const data = await createAdminInvite({ note: newInviteNote.trim(), maxUses, expiresAt });
      setCreatedInviteCode(data.code);
      setNewInviteNote("");
      setNewInviteMaxUses(1);
      setNewInviteExpiresAt("");
      await refreshRegistration();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreatingInvite(false);
    }
  }

  async function setInviteEnabled(invite: RegistrationInvite, enabled: boolean) {
    setActiveInviteId(invite.id);
    setError("");
    try {
      await (enabled ? enableAdminInvite(invite.id) : disableAdminInvite(invite.id));
      notifications.show({ title: enabled ? "Invite enabled" : "Invite disabled", message: invite.codePrefix, color: enabled ? "green" : "orange" });
      await refreshRegistration();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveInviteId("");
    }
  }

  async function removeInvite(invite: RegistrationInvite) {
    setActiveInviteId(invite.id);
    setError("");
    try {
      await deleteAdminInvite(invite.id);
      notifications.show({ title: "Invite deleted", message: invite.codePrefix, color: "blue" });
      await refreshRegistration();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setActiveInviteId("");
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
      await createAdminUser(newUsername.trim(), newPassword, newRole, newEmail.trim() || undefined);
      notifications.show({ title: "User created", message: `${newUsername.trim()} can now sign in.`, color: "green" });
      setNewUsername("");
      setNewEmail("");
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
    setEditEmail(user.email || "");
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
      await updateAdminUser(editTarget.id, { username: editUsername.trim(), email: editEmail.trim(), role: editRole });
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

  return (
    <AppShell
      header={{ height: 64 }}
      navbar={{ width: 252, breakpoint: "sm", collapsed: { mobile: !mobileNavOpen } }}
      className="page-shell admin-shell"
    >
      <Modal opened={Boolean(resetTarget)} onClose={() => setResetTarget(null)} title={`Reset ${resetTarget?.username || "user"} password`} centered closeButtonProps={{ "aria-label": "Close reset password dialog" }}>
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

      <Modal opened={Boolean(editTarget)} onClose={() => setEditTarget(null)} title={`Edit ${editTarget?.username || "user"}`} centered closeButtonProps={{ "aria-label": "Close edit user dialog" }}>
        <form onSubmit={submitEditUser}>
          <Stack gap="md">
            <TextInput label="Username" value={editUsername} onChange={(event) => setEditUsername(event.currentTarget.value)} />
            <TextInput label="Email" type="email" value={editEmail} onChange={(event) => setEditEmail(event.currentTarget.value)} />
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

      <Modal opened={Boolean(disableTarget)} onClose={() => setDisableTarget(null)} title="Disable user" centered closeButtonProps={{ "aria-label": "Close disable user dialog" }}>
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

      <AdminUserDetailModal user={detailTarget} opened={Boolean(detailTarget)} onClose={() => setDetailTarget(null)} />

      <Modal opened={Boolean(createdInviteCode)} onClose={() => setCreatedInviteCode("")} title="Invite code created" centered closeButtonProps={{ "aria-label": "Close invite code dialog" }}>
        <Stack gap="md">
          <Alert color="blue" title="Copy this code now">The full invite code is only shown once.</Alert>
          <Code className="wrap-code">{createdInviteCode}</Code>
          <Group justify="flex-end">
            <Button onClick={() => setCreatedInviteCode("")}>Close</Button>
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
          <Button variant="light" justify="flex-start">注册设置</Button>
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
                  <TextInput label="Email" type="email" value={newEmail} onChange={(event) => setNewEmail(event.currentTarget.value)} placeholder="alice@example.com" />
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
                        <Table.Th>Email</Table.Th>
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
                          <Table.Td>
                            <Stack gap={4}>
                              <Text size="sm">{user.email || "-"}</Text>
                              {user.email && <Badge color={user.emailVerified ? "green" : "orange"} variant="light" size="xs">{user.emailVerified ? "verified" : "unverified"}</Badge>}
                            </Stack>
                          </Table.Td>
                          <Table.Td><Badge color={user.role === "admin" ? "blue" : "gray"} variant="light">{user.role}</Badge></Table.Td>
                          <Table.Td><Badge color={user.disabled ? "red" : "green"} variant="light">{user.disabled ? "disabled" : "active"}</Badge></Table.Td>
                          <Table.Td><Text size="sm" c="dimmed">{formatDate(user.createdAt)}</Text></Table.Td>
                          <Table.Td><UserActions user={user} activeUserId={activeUserId} onEdit={openEditUser} onReset={openResetPassword} onDisable={requestDisableUser} onSetEnabled={setUserEnabled} onShowDetail={() => setDetailTarget(user)} /></Table.Td>
                        </Table.Tr>
                      ))}
                      {users.length === 0 && !loadingUsers && (
                        <Table.Tr>
                          <Table.Td colSpan={6}>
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
                          {user.email && <Text size="sm" c="dimmed">{user.email} · {user.emailVerified ? "verified" : "unverified"}</Text>}
                          <Code className="wrap-code">{user.id}</Code>
                        </Box>
                        <Group gap={6} wrap="nowrap">
                          <Badge color={user.role === "admin" ? "blue" : "gray"} variant="light">{user.role}</Badge>
                          <Badge color={user.disabled ? "red" : "green"} variant="light">{user.disabled ? "disabled" : "active"}</Badge>
                        </Group>
                      </Group>
                      <Text size="sm" c="dimmed">Created {formatDate(user.createdAt)}</Text>
                      <UserActions user={user} activeUserId={activeUserId} onEdit={openEditUser} onReset={openResetPassword} onDisable={requestDisableUser} onSetEnabled={setUserEnabled} onShowDetail={() => setDetailTarget(user)} fullWidth />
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

          <Box className="admin-hero">
            <Box>
              <Text className="eyebrow">Registration</Text>
              <Title order={2}>注册设置</Title>
              <Text c="dimmed" mt={6}>Control public signups and issue invite codes.</Text>
            </Box>
            <Button variant="light" onClick={refreshRegistration} loading={loadingInvites}>Refresh</Button>
          </Box>

          <Box className="admin-content-grid">
            <Card className="admin-card" shadow="sm" padding="lg" radius="xl" withBorder>
              <Title order={3} size="h4" mb="md">Signup policy</Title>
              <Stack gap="md">
                <Switch
                  label="Enable registration"
                  description="When disabled, the login page hides account creation and the API rejects registration."
                  checked={registrationSettings.enabled}
                  onChange={(event) => updateRegistrationSetting({ enabled: event.currentTarget.checked })}
                />
                <Switch
                  label="Require invite code"
                  description="Invite codes are checked before email verification is sent."
                  checked={registrationSettings.requireInvite}
                  onChange={(event) => updateRegistrationSetting({ requireInvite: event.currentTarget.checked })}
                />
              </Stack>
            </Card>

            <Card className="admin-card" shadow="sm" padding="lg" radius="xl" withBorder>
              <Title order={3} size="h4" mb="md">Create invite</Title>
              <form onSubmit={submitCreateInvite}>
                <Stack gap="md">
                  <TextInput label="Note" value={newInviteNote} onChange={(event) => setNewInviteNote(event.currentTarget.value)} placeholder="For a teammate" />
                  <NumberInput label="Max uses" min={1} value={newInviteMaxUses} onChange={setNewInviteMaxUses} />
                  <TextInput label="Expires at" type="datetime-local" value={newInviteExpiresAt} onChange={(event) => setNewInviteExpiresAt(event.currentTarget.value)} />
                  <Button type="submit" loading={creatingInvite}>Create invite</Button>
                </Stack>
              </form>
            </Card>
          </Box>

          <Box className="admin-hero">
            <Box>
              <Text className="eyebrow">Direct transport</Text>
              <Title order={2}>直连 STUN</Title>
              <Text c="dimmed" mt={6}>The browser probes these servers and keeps the reachable ones before it connects to an Agent.</Text>
            </Box>
            <Button variant="light" onClick={refreshDirect} loading={loadingDirect}>Refresh</Button>
          </Box>

          <Card className="admin-card" shadow="sm" padding="lg" radius="xl" withBorder>
            <Title order={3} size="h4" mb="md">STUN servers</Title>
            <Stack gap="md">
              <Alert color="yellow" title="Third-party dependency">
                These are public STUN servers without an availability guarantee. Clear the list to disable the direct data plane. The Cloud relay stays available either way.
              </Alert>
              {directRows.map((row, index) => (
                <Group key={row.id} gap="xs" wrap="nowrap" align="flex-end">
                  <TextInput
                    label={index === 0 ? "STUN URL" : undefined}
                    placeholder="stun:stun.example.com:3478"
                    value={row.value}
                    onChange={(event) => setDirectRows((rows) => rows.map((item) => (item.id === row.id ? { ...item, value: event.currentTarget.value } : item)))}
                    style={{ flex: 1 }}
                  />
                  <Button variant="subtle" color="red" onClick={() => setDirectRows((rows) => rows.filter((item) => item.id !== row.id))}>Remove</Button>
                </Group>
              ))}
              {directRows.length === 0 && <Text c="dimmed" size="sm">No STUN server is configured. The direct data plane is disabled.</Text>}
              <Group gap="sm">
                <Button
                  variant="light"
                  disabled={directRows.length >= (directSettings?.maxStunUrls ?? 0)}
                  onClick={() => setDirectRows((rows) => [...rows, { id: directRowSeq.current++, value: "" }])}
                >
                  Add server
                </Button>
                <Button
                  loading={savingDirect}
                  onClick={() => saveDirect(directRows.map((row) => row.value.trim()).filter((value) => value.length > 0))}
                >
                  Save
                </Button>
                <Button variant="light" disabled={!directSettings || savingDirect} onClick={() => saveDirect(directSettings?.defaultStunUrls ?? [])}>
                  Restore defaults
                </Button>
                <Button variant="light" color="orange" disabled={!directSettings || savingDirect} onClick={() => saveDirect([])}>
                  Disable direct
                </Button>
              </Group>
            </Stack>
          </Card>

          <Card className="admin-card admin-table-card" shadow="sm" padding="lg" radius="xl" withBorder>
            <Group justify="space-between" mb="md">
              <Title order={3} size="h4">Invite codes</Title>
              {loadingInvites && <Loader size="sm" />}
            </Group>
            <ScrollArea>
              <Table verticalSpacing="sm" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Code</Table.Th>
                    <Table.Th>Note</Table.Th>
                    <Table.Th>Usage</Table.Th>
                    <Table.Th>Status</Table.Th>
                    <Table.Th>Expires</Table.Th>
                    <Table.Th>Actions</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {invites.map((invite) => (
                    <Table.Tr key={invite.id}>
                      <Table.Td><Code>{invite.codePrefix}...</Code></Table.Td>
                      <Table.Td><Text size="sm">{invite.note || "-"}</Text></Table.Td>
                      <Table.Td><Text size="sm">{invite.usedCount}/{invite.maxUses}</Text></Table.Td>
                      <Table.Td><Badge color={invite.disabled ? "red" : invite.usedCount >= invite.maxUses ? "gray" : "green"} variant="light">{invite.disabled ? "disabled" : invite.usedCount >= invite.maxUses ? "used" : "active"}</Badge></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{invite.expiresAt ? formatDate(invite.expiresAt) : "never"}</Text></Table.Td>
                      <Table.Td>
                        <Group gap="xs" wrap="nowrap">
                          {invite.disabled ? (
                            <Button size="xs" color="green" variant="light" loading={activeInviteId === invite.id} onClick={() => setInviteEnabled(invite, true)}>Enable</Button>
                          ) : (
                            <Button size="xs" color="orange" variant="light" loading={activeInviteId === invite.id} onClick={() => setInviteEnabled(invite, false)}>Disable</Button>
                          )}
                          <Button size="xs" color="red" variant="light" loading={activeInviteId === invite.id} onClick={() => removeInvite(invite)}>Delete</Button>
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                  {invites.length === 0 && !loadingInvites && (
                    <Table.Tr>
                      <Table.Td colSpan={6}>
                        <div className="empty-state compact">
                          <strong>No invites found</strong>
                          <span>Create an invite code before requiring invite-only registration.</span>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  )}
                </Table.Tbody>
              </Table>
            </ScrollArea>
          </Card>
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
  onShowDetail,
  fullWidth = false,
}: {
  user: AdminUser;
  activeUserId: string;
  onEdit: (user: AdminUser) => void;
  onReset: (user: AdminUser) => void;
  onDisable: (user: AdminUser) => void;
  onSetEnabled: (user: AdminUser, enabled: boolean) => void;
  onShowDetail: (user: AdminUser) => void;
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
      <Button size="xs" variant="subtle" onClick={() => onShowDetail(user)}>明细</Button>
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
