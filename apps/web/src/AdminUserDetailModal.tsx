import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Badge,
  Code,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Stack,
  Table,
  Tabs,
  Text,
} from "@mantine/core";
import {
  AdminAuthSession,
  AdminPushSubscription,
  AdminUser,
  AdminUserDevice,
  AdminWebClient,
  listAdminUserClients,
  listAdminUserDevices,
  listAdminUserPushSubscriptions,
  listAdminUserSessions,
} from "./api";

// AdminUserDetailModal 展示单个用户的推送订阅、登录会话和终端明细。
// 明细来自后台只读接口，接口只返回凭据指纹，所以这里不会看到完整凭据。
export function AdminUserDetailModal({
  user,
  opened,
  onClose,
}: {
  user: AdminUser | null;
  opened: boolean;
  onClose: () => void;
}) {
  const [subscriptions, setSubscriptions] = useState<AdminPushSubscription[]>([]);
  const [clients, setClients] = useState<AdminWebClient[]>([]);
  const [sessions, setSessions] = useState<AdminAuthSession[]>([]);
  const [devices, setDevices] = useState<AdminUserDevice[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (userID: string) => {
    setLoading(true);
    setError("");
    try {
      // 三份明细互相独立，所以一起请求，任意一个失败都会显示错误。
      const [subscriptionData, sessionData, deviceData, clientData] = await Promise.all([
        listAdminUserPushSubscriptions(userID),
        listAdminUserSessions(userID),
        listAdminUserDevices(userID),
        listAdminUserClients(userID),
      ]);
      setSubscriptions(subscriptionData.subscriptions ?? []);
      setSessions(sessionData.sessions ?? []);
      setDevices(deviceData.devices ?? []);
      setClients(clientData.clients ?? []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!opened || !user) return;
    setSubscriptions([]);
    setSessions([]);
    setDevices([]);
    setClients([]);
    void load(user.id);
  }, [opened, user, load]);

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={user ? `${user.username} · 订阅与终端` : "订阅与终端"}
      size="xl"
      centered
      closeButtonProps={{ "aria-label": "Close user detail dialog" }}
    >
      <Stack gap="md">
        {error && <Alert color="red" title="加载失败">{error}</Alert>}
        {loading && (
          <Group gap="xs">
            <Loader size="sm" />
            <Text size="sm" c="dimmed">正在加载明细…</Text>
          </Group>
        )}
        <Tabs defaultValue="subscriptions" keepMounted={false}>
          <Tabs.List>
            <Tabs.Tab value="subscriptions">推送订阅 ({subscriptions.length})</Tabs.Tab>
            <Tabs.Tab value="sessions">登录会话 ({sessions.length})</Tabs.Tab>
            <Tabs.Tab value="devices">终端 ({devices.length})</Tabs.Tab>
            <Tabs.Tab value="clients">客户端 ({clients.length})</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="subscriptions" pt="md">
            <ScrollArea>
              <Table verticalSpacing="sm" highlightOnHover miw={860}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>端点前缀</Table.Th>
                    <Table.Th>会话指纹</Table.Th>
                    <Table.Th>密钥指纹</Table.Th>
                    <Table.Th>到期时间</Table.Th>
                    <Table.Th>状态</Table.Th>
                    <Table.Th>待投递</Table.Th>
                    <Table.Th>最近活动</Table.Th>
                    <Table.Th>创建时间</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {subscriptions.map((entry) => (
                    <Table.Tr key={entry.id}>
                      <Table.Td><Code className="wrap-code">{entry.endpointPrefix}</Code></Table.Td>
                      <Table.Td><Code className="wrap-code">{entry.sessionFingerprint}</Code></Table.Td>
                      <Table.Td><Code className="wrap-code">{entry.keyFingerprint}</Code></Table.Td>
                      <Table.Td>
                        <Text size="sm" c="dimmed">
                          {entry.expirationTime === null ? "无到期时间" : formatDateTime(entry.expirationTime)}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6} wrap="nowrap">
                          <Badge color={entry.expired ? "red" : "green"} variant="light">
                            {entry.expired ? "已过期" : "有效"}
                          </Badge>
                          {!entry.sessionValid && <Badge color="orange" variant="light">会话失效</Badge>}
                        </Group>
                      </Table.Td>
                      <Table.Td><Text size="sm">{entry.pendingOutbox}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{entry.lastActivityAt ? formatDateTime(entry.lastActivityAt) : "-"}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.createdAt)}</Text></Table.Td>
                    </Table.Tr>
                  ))}
                  {subscriptions.length === 0 && !loading && (
                    <Table.Tr>
                      <Table.Td colSpan={8}>
                        <div className="empty-state compact">
                          <strong>没有推送订阅</strong>
                          <span>该用户没有注册任何 Web Push 订阅。</span>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  )}
                </Table.Tbody>
              </Table>
            </ScrollArea>
          </Tabs.Panel>

          <Tabs.Panel value="sessions" pt="md">
            <ScrollArea>
              <Table verticalSpacing="sm" highlightOnHover miw={760}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>会话指纹</Table.Th>
                    <Table.Th>创建时间</Table.Th>
                    <Table.Th>到期时间</Table.Th>
                    <Table.Th>状态</Table.Th>
                    <Table.Th>绑定订阅</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {sessions.map((entry) => (
                    <Table.Tr key={entry.fingerprint}>
                      <Table.Td><Code className="wrap-code">{entry.fingerprint}</Code></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.createdAt)}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.expiresAt)}</Text></Table.Td>
                      <Table.Td>
                        <Badge color={entry.expired ? "red" : "green"} variant="light">
                          {entry.expired ? "已过期" : "有效"}
                        </Badge>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6} wrap="nowrap">
                          <Badge color="gray" variant="light">{entry.subscriptionCount}</Badge>
                          {entry.subscriptionIds.map((id) => (
                            <Code key={id} className="wrap-code">{id}</Code>
                          ))}
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                  {sessions.length === 0 && !loading && (
                    <Table.Tr>
                      <Table.Td colSpan={5}>
                        <div className="empty-state compact">
                          <strong>没有登录会话</strong>
                          <span>该用户当前没有活跃的登录会话。</span>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  )}
                </Table.Tbody>
              </Table>
            </ScrollArea>
          </Tabs.Panel>

          <Tabs.Panel value="clients" pt="md">
            <ScrollArea>
              <Table verticalSpacing="sm" highlightOnHover miw={760}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>客户端 ID</Table.Th>
                    <Table.Th>会话指纹</Table.Th>
                    <Table.Th>最近连接</Table.Th>
                    <Table.Th>最近活动</Table.Th>
                    <Table.Th>创建时间</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {clients.map((entry) => (
                    <Table.Tr key={entry.id}>
                      <Table.Td><Code className="wrap-code">{entry.id}</Code></Table.Td>
                      <Table.Td><Code className="wrap-code">{entry.sessionFingerprint}</Code></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.lastConnectedAt)}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.lastSeenAt)}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.createdAt)}</Text></Table.Td>
                    </Table.Tr>
                  ))}
                  {clients.length === 0 && !loading && (
                    <Table.Tr>
                      <Table.Td colSpan={5}>
                        <div className="empty-state compact">
                          <strong>没有客户端记录</strong>
                          <span>该用户还没有上报过浏览器客户端。</span>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  )}
                </Table.Tbody>
              </Table>
            </ScrollArea>
          </Tabs.Panel>

          <Tabs.Panel value="devices" pt="md">
            <ScrollArea>
              <Table verticalSpacing="sm" highlightOnHover miw={760}>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>终端名称</Table.Th>
                    <Table.Th>终端 ID</Table.Th>
                    <Table.Th>访问角色</Table.Th>
                    <Table.Th>状态</Table.Th>
                    <Table.Th>最近活动</Table.Th>
                    <Table.Th>创建时间</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {devices.map((entry) => (
                    <Table.Tr key={entry.id}>
                      <Table.Td><Text fw={700}>{entry.name}</Text></Table.Td>
                      <Table.Td><Code className="wrap-code">{entry.id}</Code></Table.Td>
                      <Table.Td><Badge color="blue" variant="light">{entry.accessRole}</Badge></Table.Td>
                      <Table.Td>
                        <Group gap={6} wrap="nowrap">
                          <Badge color={entry.revoked ? "red" : entry.online ? "green" : "gray"} variant="light">
                            {entry.revoked ? "已吊销" : entry.online ? "在线" : "离线"}
                          </Badge>
                        </Group>
                      </Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{entry.lastActivityAt ? formatDateTime(entry.lastActivityAt) : "-"}</Text></Table.Td>
                      <Table.Td><Text size="sm" c="dimmed">{formatDateTime(entry.createdAt)}</Text></Table.Td>
                    </Table.Tr>
                  ))}
                  {devices.length === 0 && !loading && (
                    <Table.Tr>
                      <Table.Td colSpan={6}>
                        <div className="empty-state compact">
                          <strong>没有终端</strong>
                          <span>该用户没有注册终端，也没有被授权访问其他终端。</span>
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  )}
                </Table.Tbody>
              </Table>
            </ScrollArea>
          </Tabs.Panel>
        </Tabs>
      </Stack>
    </Modal>
  );
}

// formatDateTime 把 ISO 时间串格式化为本地时间。时间无效时返回 "-"。
function formatDateTime(value: string | number) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString();
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
