import { Alert, Button, Group, Modal, NativeSelect, Select, Stack, Table, Text, TextInput } from "@mantine/core";
import { FormEvent } from "react";
import { ResourceGrant } from "./api";
import { useMobileOverlay } from "./useMobileOverlayHistory";

export type ShareTarget = {
  resourceType: ResourceGrant["resourceType"];
  resourceId: string;
  name: string;
  description?: string;
};

export function ResourceShareModal({
  busy,
  error,
  onClose,
  onDeleteShare,
  onRoleChange,
  onSubmit,
  onUpdateShareRole,
  onUserChange,
  opened,
  role,
  shares,
  target,
  user,
}: {
  busy: boolean;
  error: string;
  onClose: () => void;
  onDeleteShare: (shareId: string) => void;
  onRoleChange: (role: ResourceGrant["role"]) => void;
  onSubmit: (event: FormEvent) => void;
  onUpdateShareRole: (shareId: string, role: ResourceGrant["role"]) => void;
  onUserChange: (value: string) => void;
  opened: boolean;
  role: ResourceGrant["role"];
  shares: ResourceGrant[];
  target?: ShareTarget;
  user: string;
}) {
  const { handleClose, isMobile } = useMobileOverlay("resource-share", opened, onClose);

  const inviteForm = (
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
        <Button type="submit" disabled={!target || !user.trim()} loading={busy}>Share {target?.resourceType || "resource"}</Button>
      </Stack>
    </form>
  );

  const sharesHeading = <Text fw={700} size="sm">Current shares</Text>;

  const sharesContent = shares.length === 0 ? (
    <Text size="sm" c="dimmed">No users have access yet.</Text>
  ) : isMobile ? (
    <Stack gap="sm" className="resource-share-mobile-list">
      {shares.map((share) => {
        const label = share.username || share.userEmail || share.userId;
        return (
          <div key={share.id} className="resource-share-mobile-card">
            <div className="resource-share-mobile-card-head">
              <div className="resource-share-mobile-card-user">
                <Text size="sm" fw={700}>{label}</Text>
                {(share.username || share.userEmail) && <Text size="xs" c="dimmed">{share.userEmail || share.userId}</Text>}
              </div>
            </div>
            <NativeSelect
              aria-label={`Role for ${label}`}
              data={shareRoleOptions}
              disabled={busy}
              value={share.role}
              onChange={(event) => {
                const nextRole = event.currentTarget.value as ResourceGrant["role"];
                if (nextRole !== share.role) onUpdateShareRole(share.id, nextRole);
              }}
              className="resource-share-mobile-role"
            />
            <Button
              size="sm"
              color="red"
              variant="subtle"
              onClick={() => onDeleteShare(share.id)}
              loading={busy}
              className="resource-share-mobile-remove"
            >
              Remove
            </Button>
          </div>
        );
      })}
    </Stack>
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
            <Table.Td>
              <NativeSelect
                aria-label={`Role for ${share.username || share.userEmail || share.userId}`}
                data={shareRoleOptions}
                disabled={busy}
                value={share.role}
                onChange={(event) => {
                  const nextRole = event.currentTarget.value as ResourceGrant["role"];
                  if (nextRole !== share.role) onUpdateShareRole(share.id, nextRole);
                }}
                size="xs"
              />
            </Table.Td>
            <Table.Td>
              <Group justify="flex-end">
                <Button size="xs" color="red" variant="subtle" onClick={() => onDeleteShare(share.id)} loading={busy}>Remove</Button>
              </Group>
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      title={target ? `Share ${target.name}` : "Share resource"}
      centered={!isMobile}
      fullScreen={isMobile}
      size="lg"
      closeButtonProps={{ "aria-label": "Close share dialog" }}
      classNames={isMobile ? {
        content: "resource-share-modal resource-share-modal-mobile",
        header: "resource-share-header-mobile",
        body: "resource-share-body-mobile",
      } : undefined}
    >
      <Stack gap="md" className={isMobile ? "resource-share-mobile-shell" : undefined}>
        {target?.description && <Text size="sm" c="dimmed">{target.description}</Text>}
        {target && <Text size="xs" c="dimmed">{target.resourceType}: {target.resourceId}</Text>}
        {error && <Alert color="red" title="Sharing failed">{error}</Alert>}
        {inviteForm}
        {isMobile ? (
          <div className="resource-share-mobile-shares">
            {sharesHeading}
            {sharesContent}
          </div>
        ) : (
          <Stack gap="xs">
            {sharesHeading}
            {sharesContent}
          </Stack>
        )}
        {isMobile && <div className="resource-share-mobile-bottom-spacer" />}
      </Stack>
    </Modal>
  );
}

const shareRoleOptions = [{ value: "viewer", label: "Viewer" }, { value: "operator", label: "Operator" }];
