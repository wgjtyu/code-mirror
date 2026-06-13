import { Badge, Card, Code, Group, ScrollArea, Stack, Text, Title } from "@mantine/core";
import { Device, Session } from "./api";
import { PendingPermission, PendingQuestion } from "./store";
import { pendingCountForSession } from "./pending";

export function SessionList({
  activeProjectPath,
  devicePendingPermissions,
  devicePendingQuestions,
  onLoadMessages,
  selectedDevice,
  selectedSessionId,
  sessions,
}: {
  activeProjectPath: string;
  devicePendingPermissions: PendingPermission[];
  devicePendingQuestions: PendingQuestion[];
  onLoadMessages: (sessionId: string) => void;
  selectedDevice?: Device;
  selectedSessionId: string;
  sessions: Session[];
}) {
  return (
    <Card className="console-panel session-list-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md">
        <Title order={2} size="h4">{selectedDevice?.name || "No device"}</Title>
        <Badge color={selectedDevice?.online ? "green" : "gray"} variant="light">{selectedDevice?.online ? "tunnel live" : "waiting"}</Badge>
      </Group>
      {selectedDevice && <Text size="sm" c="dimmed" mb="md">Device ID: <Code>{selectedDevice.id}</Code></Text>}
      {activeProjectPath && <Text size="sm" c="dimmed" mb="md">Project: <Code className="wrap-code">{activeProjectPath}</Code></Text>}
      <ScrollArea h={{ base: 280, lg: 460 }} mt="md" offsetScrollbars>
        <Stack gap="sm" pr="xs">
          {sessions.length === 0 && (
            <div className="empty-state">
              <strong>No sessions loaded</strong>
              <span>Choose a recent project or enter a path from the Project card.</span>
            </div>
          )}
          {sessions.map((session) => {
            const sessionPendingCount = pendingCountForSession(session.id, devicePendingPermissions, devicePendingQuestions);
            const sessionNeedsInput = sessionPendingCount > 0;
            return (
              <Card key={session.id} component="button" type="button" className={session.id === selectedSessionId ? "select-card active" : "select-card"} onClick={() => onLoadMessages(session.id)} withBorder>
                <Group justify="space-between" gap="xs" wrap="nowrap">
                  <Text fw={700}>{session.title || "Untitled session"}</Text>
                  {sessionNeedsInput && <Badge color="orange" variant="filled" size="xs">{sessionPendingCount} input</Badge>}
                </Group>
                <Code className="wrap-code">{session.id}</Code>
              </Card>
            );
          })}
        </Stack>
      </ScrollArea>
    </Card>
  );
}
