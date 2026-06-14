import { Alert, Badge, Button, Group, Modal, Select, Stack, Table, Text, TextInput } from "@mantine/core";
import { FormEvent } from "react";
import { Device, ResourceGrant } from "./api";

export function DeviceShareModal({
  busy,
  device,
  error,
  onClose,
  onDeleteShare,
  onRoleChange,
  onSubmit,
  onUserChange,
  opened,
  role,
  shares,
  user,
}: {
  busy: boolean;
  device?: Device;
  error: string;
  onClose: () => void;
  onDeleteShare: (shareId: string) => void;
  onRoleChange: (role: ResourceGrant["role"]) => void;
  onSubmit: (event: FormEvent) => void;
  onUserChange: (value: string) => void;
  opened: boolean;
  role: ResourceGrant["role"];
  shares: ResourceGrant[];
  user: string;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title={device ? `Share ${device.name}` : "Share device"} centered size="lg">
      <Stack gap="md">
        {device && <Text size="sm" c="dimmed">Device ID: {device.id}</Text>}
        {error && <Alert color="red" title="Sharing failed">{error}</Alert>}
        <form onSubmit={onSubmit}>
          <Stack gap="sm">
            <TextInput label="User" description="Username, email, or user ID" value={user} onChange={(event) => onUserChange(event.currentTarget.value)} placeholder="alice@example.com" />
            <Select
              label="Role"
              description="Viewer can read sessions and receive realtime events. Operator can also send prompts and perform actions."
              value={role}
              onChange={(value) => onRoleChange((value || "viewer") as ResourceGrant["role"])}
              data={[{ value: "viewer", label: "Viewer" }, { value: "operator", label: "Operator" }]}
              allowDeselect={false}
            />
            <Button type="submit" disabled={!device || !user.trim()} loading={busy}>Share device</Button>
          </Stack>
        </form>
        <Stack gap="xs">
          <Text fw={700} size="sm">Current shares</Text>
          {shares.length === 0 ? (
            <Text size="sm" c="dimmed">No users have access yet.</Text>
          ) : (
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>User</Table.Th>
                  <Table.Th>Role</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {shares.map((share) => (
                  <Table.Tr key={share.id}>
                    <Table.Td>
                      <Text size="sm" fw={600}>{share.username || share.userEmail || share.userId}</Text>
                      {(share.username || share.userEmail) && <Text size="xs" c="dimmed">{share.userEmail || share.userId}</Text>}
                    </Table.Td>
                    <Table.Td><Badge variant="light">{share.role}</Badge></Table.Td>
                    <Table.Td>
                      <Group justify="flex-end">
                        <Button size="xs" color="red" variant="subtle" onClick={() => onDeleteShare(share.id)} loading={busy}>Remove</Button>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      </Stack>
    </Modal>
  );
}
