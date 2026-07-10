import { useState } from "react";
import { ActionIcon, Badge, Box, Button, Card, Code, Group, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { IconShare3 } from "@tabler/icons-react";
import { ProjectResource, SessionResource } from "./api";

export type NavbarSharedContentProps = {
  deviceNames: Record<string, string>;
  onOpenProject: (project: ProjectResource) => void;
  onOpenSession: (session: SessionResource) => void;
  onManageProject: (project: ProjectResource) => void;
  onManageSession: (session: SessionResource) => void;
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  projects: ProjectResource[];
  sessions: SessionResource[];
  onItemActivated?: () => void;
};

export function NavbarSharedContent({
  deviceNames,
  onOpenProject,
  onOpenSession,
  onManageProject,
  onManageSession,
  ownedProjects,
  ownedSessions,
  projects,
  sessions,
  onItemActivated,
}: NavbarSharedContentProps) {
  const [tab, setTab] = useState<"with-me" | "by-me">("with-me");
  const count = projects.length + sessions.length;
  const ownedCount = ownedProjects.length + ownedSessions.length;
  return (
    <Stack gap="md" className="shared-content-stack">
      <Group grow gap="xs">
        <Button size="xs" variant={tab === "with-me" ? "filled" : "light"} onClick={() => setTab("with-me")}>With me ({count})</Button>
        <Button size="xs" variant={tab === "by-me" ? "filled" : "light"} onClick={() => setTab("by-me")}>By me ({ownedCount})</Button>
      </Group>
      {tab === "with-me" ? (
        count === 0 ? (
          <div className="empty-state compact">
            <strong>No shared resources</strong>
            <span>Projects and sessions shared with you will appear here.</span>
          </div>
        ) : (
          <ResourceGroups
            deviceNames={deviceNames}
            projects={projects}
            sessions={sessions}
            onOpenProject={(project) => { onOpenProject(project); onItemActivated?.(); }}
            onOpenSession={(session) => { onOpenSession(session); onItemActivated?.(); }}
          />
        )
      ) : ownedCount === 0 ? (
        <div className="empty-state compact">
          <strong>No shared-by-you resources</strong>
          <span>Resources you share with others will appear here.</span>
        </div>
      ) : (
        <OwnedResourceGroups
          deviceNames={deviceNames}
          projects={ownedProjects}
          sessions={ownedSessions}
          onManageProject={(project) => { onManageProject(project); onItemActivated?.(); }}
          onManageSession={(session) => { onManageSession(session); onItemActivated?.(); }}
        />
      )}
    </Stack>
  );
}

export function NavbarSharedPopover({
  deviceNames,
  onOpenProject,
  onOpenSession,
  onManageProject,
  onManageSession,
  ownedProjects,
  ownedSessions,
  projects,
  sessions,
  compact = false,
}: NavbarSharedContentProps & { compact?: boolean }) {
  const [opened, setOpened] = useState(false);
  const count = projects.length + sessions.length;
  const close = () => setOpened(false);
  return (
    <Popover width={420} position="bottom-end" shadow="xl" withArrow opened={opened} onChange={setOpened} transitionProps={{ duration: 0 }}>
      <Popover.Target>
        {compact ? (
          <ActionIcon aria-label={`Shares (${count})`} className={count > 0 ? "navbar-icon-button active" : "navbar-icon-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "cyan" : "blue"} size="lg" onClick={() => setOpened((value) => !value)}>
            <IconShare3 size={20} stroke={2.2} />
            {count > 0 && <Badge className="navbar-icon-badge" color="cyan" size="xs" variant="filled">{count}</Badge>}
          </ActionIcon>
        ) : (
          <Button className={count > 0 ? "navbar-shared-button active" : "navbar-shared-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "cyan" : "blue"} onClick={() => setOpened((value) => !value)}>
            Shares({count})
          </Button>
        )}
      </Popover.Target>
      <Popover.Dropdown className="navbar-shared-dropdown">
        <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
          <NavbarSharedContent
            deviceNames={deviceNames}
            projects={projects}
            sessions={sessions}
            ownedProjects={ownedProjects}
            ownedSessions={ownedSessions}
            onOpenProject={onOpenProject}
            onOpenSession={onOpenSession}
            onManageProject={onManageProject}
            onManageSession={onManageSession}
            onItemActivated={close}
          />
        </ScrollArea.Autosize>
      </Popover.Dropdown>
    </Popover>
  );
}

function ResourceGroups({ deviceNames, projects, sessions, onOpenProject, onOpenSession }: { deviceNames: Record<string, string>; projects: ProjectResource[]; sessions: SessionResource[]; onOpenProject: (project: ProjectResource) => void; onOpenSession: (session: SessionResource) => void }) {
  const groups = groupResourcesByDevice(projects, sessions, deviceNames);
  return (
    <Stack gap="md">
      {groups.map((group) => (
        <Stack key={group.deviceId} gap="xs">
          <Text fw={900} size="xs" tt="uppercase" c="dimmed">{group.label}</Text>
          <SharedProjectList projects={group.projects} onOpenProject={onOpenProject} />
          <SharedSessionList sessions={group.sessions} onOpenSession={onOpenSession} />
        </Stack>
      ))}
    </Stack>
  );
}

function OwnedResourceGroups({ deviceNames, projects, sessions, onManageProject, onManageSession }: { deviceNames: Record<string, string>; projects: ProjectResource[]; sessions: SessionResource[]; onManageProject: (project: ProjectResource) => void; onManageSession: (session: SessionResource) => void }) {
  const groups = groupResourcesByDevice(projects, sessions, deviceNames);
  return (
    <Stack gap="md">
      {groups.map((group) => (
        <Stack key={group.deviceId} gap="xs">
          <Text fw={900} size="xs" tt="uppercase" c="dimmed">{group.label}</Text>
          <OwnedProjectList projects={group.projects} onManageProject={onManageProject} />
          <OwnedSessionList sessions={group.sessions} onManageSession={onManageSession} />
        </Stack>
      ))}
    </Stack>
  );
}

function SharedProjectList({ projects, onOpenProject }: { projects: ProjectResource[]; onOpenProject: (project: ProjectResource) => void }) {
  if (projects.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Projects</Text>
      {projects.map((project) => (
        <Card key={project.id} role="button" tabIndex={0} aria-label={project.title || resourceName(project.directory)} className="shared-resource-card" withBorder onClick={() => onOpenProject(project)} onKeyDown={(event) => { if (event.key === "Enter") onOpenProject(project); }}>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Box>
              <Text fw={700} size="sm">{project.title || resourceName(project.directory)}</Text>
              <Code className="wrap-code">{project.directory}</Code>
            </Box>
            {project.accessRole && <Badge color={project.accessRole === "operator" ? "blue" : "gray"} variant="light" size="xs">{project.accessRole}</Badge>}
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function OwnedProjectList({ projects, onManageProject }: { projects: ProjectResource[]; onManageProject: (project: ProjectResource) => void }) {
  if (projects.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Projects</Text>
      {projects.map((project) => (
        <Card key={project.id} className="shared-resource-card" withBorder>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Box>
              <Text fw={700} size="sm">{project.title || resourceName(project.directory)}</Text>
              <Code className="wrap-code">{project.directory}</Code>
            </Box>
            <Button size="compact-xs" variant="subtle" onClick={() => onManageProject(project)}>Manage shares</Button>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function OwnedSessionList({ sessions, onManageSession }: { sessions: SessionResource[]; onManageSession: (session: SessionResource) => void }) {
  if (sessions.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Sessions</Text>
      {sessions.map((session) => (
        <Card key={session.id} className="shared-resource-card" withBorder>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Box>
              <Text fw={700} size="sm">{session.title || "Untitled session"}</Text>
              <Code className="wrap-code">{session.directory || session.id}</Code>
            </Box>
            <Button size="compact-xs" variant="subtle" onClick={() => onManageSession(session)}>Manage shares</Button>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function SharedSessionList({ sessions, onOpenSession }: { sessions: SessionResource[]; onOpenSession: (session: SessionResource) => void }) {
  if (sessions.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Sessions</Text>
      {sessions.map((session) => (
        <Card key={session.id} role="button" tabIndex={0} aria-label={session.title || "Untitled session"} className="shared-resource-card" withBorder onClick={() => onOpenSession(session)} onKeyDown={(event) => { if (event.key === "Enter") onOpenSession(session); }}>
          <Group justify="space-between" gap="xs" wrap="nowrap">
            <Box>
              <Text fw={700} size="sm">{session.title || "Untitled session"}</Text>
              <Code className="wrap-code">{session.directory || session.id}</Code>
            </Box>
            {session.accessRole && <Badge color={session.accessRole === "operator" ? "blue" : "gray"} variant="light" size="xs">{session.accessRole}</Badge>}
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function resourceName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

function groupResourcesByDevice(projects: ProjectResource[], sessions: SessionResource[], deviceNames: Record<string, string>) {
  const deviceIds = Array.from(new Set([...projects.map((project) => project.deviceId), ...sessions.map((session) => session.deviceId)]));
  return deviceIds.sort((a, b) => deviceLabel(a, deviceNames).localeCompare(deviceLabel(b, deviceNames))).map((deviceId) => ({
    deviceId,
    label: deviceLabel(deviceId, deviceNames),
    projects: projects.filter((project) => project.deviceId === deviceId),
    sessions: sessions.filter((session) => session.deviceId === deviceId),
  }));
}

function deviceLabel(deviceId: string, deviceNames: Record<string, string>) {
  return deviceNames[deviceId] || `Device ${deviceId.slice(0, 8)}`;
}
