import { useState } from "react";
import { Badge, Box, Button, Card, Code, Group, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { ProjectResource, Session, SessionResource } from "./api";

export function NavbarSharedPopover({
  onOpenProject,
  onOpenSession,
  onManageProject,
  onManageSession,
  ownedProjects,
  ownedSessions,
  projects,
  sessions,
}: {
  onOpenProject: (directory: string) => void;
  onOpenSession: (session: Session) => void;
  onManageProject: (project: ProjectResource) => void;
  onManageSession: (session: Session) => void;
  ownedProjects: ProjectResource[];
  ownedSessions: SessionResource[];
  projects: ProjectResource[];
  sessions: SessionResource[];
}) {
  const [tab, setTab] = useState<"with-me" | "by-me">("with-me");
  const [opened, setOpened] = useState(false);
  const count = projects.length + sessions.length;
  const ownedCount = ownedProjects.length + ownedSessions.length;
  const close = () => setOpened(false);
  return (
    <Popover width={420} position="bottom-end" shadow="xl" withArrow opened={opened} onChange={setOpened}>
      <Popover.Target>
        <Button className={count > 0 ? "navbar-shared-button active" : "navbar-shared-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "cyan" : "blue"} onClick={() => setOpened((value) => !value)}>
          Shares({count})
        </Button>
      </Popover.Target>
      <Popover.Dropdown className="navbar-shared-dropdown">
        <Group grow gap="xs" mb="md">
          <Button size="xs" variant={tab === "with-me" ? "filled" : "light"} onClick={() => setTab("with-me")}>With me ({count})</Button>
          <Button size="xs" variant={tab === "by-me" ? "filled" : "light"} onClick={() => setTab("by-me")}>By me ({ownedCount})</Button>
        </Group>
        {tab === "with-me" ? (
          <>
            {count === 0 ? (
              <div className="empty-state compact">
                <strong>No shared resources</strong>
                <span>Projects and sessions shared with you will appear here.</span>
              </div>
            ) : (
              <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
                <Stack gap="md">
                  <SharedProjectList projects={projects} onOpenProject={(directory) => { onOpenProject(directory); close(); }} />
                  <SharedSessionList sessions={sessions} onOpenSession={(session) => { onOpenSession(session); close(); }} />
                </Stack>
              </ScrollArea.Autosize>
            )}
          </>
        ) : (
          <>
            {ownedCount === 0 ? (
              <div className="empty-state compact">
                <strong>No shared-by-you resources</strong>
                <span>Resources you share with others will appear here.</span>
              </div>
            ) : (
              <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
                <Stack gap="md">
                  <OwnedProjectList projects={ownedProjects} onManageProject={(project) => { onManageProject(project); close(); }} />
                  <OwnedSessionList sessions={ownedSessions} onManageSession={(session) => { onManageSession(session); close(); }} />
                </Stack>
              </ScrollArea.Autosize>
            )}
          </>
        )}
      </Popover.Dropdown>
    </Popover>
  );
}

function SharedProjectList({ projects, onOpenProject }: { projects: ProjectResource[]; onOpenProject: (directory: string) => void }) {
  if (projects.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Projects</Text>
      {projects.map((project) => (
        <Card key={project.id} role="button" tabIndex={0} className="shared-resource-card" withBorder onClick={() => onOpenProject(project.directory)} onKeyDown={(event) => { if (event.key === "Enter") onOpenProject(project.directory); }}>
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

function OwnedSessionList({ sessions, onManageSession }: { sessions: SessionResource[]; onManageSession: (session: Session) => void }) {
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
            <Button size="compact-xs" variant="subtle" onClick={() => onManageSession(toSession(session))}>Manage shares</Button>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function SharedSessionList({ sessions, onOpenSession }: { sessions: SessionResource[]; onOpenSession: (session: Session) => void }) {
  if (sessions.length === 0) return null;
  return (
    <Stack gap="xs">
      <Text fw={800} size="sm">Sessions</Text>
      {sessions.map((session) => (
        <Card key={session.id} role="button" tabIndex={0} className="shared-resource-card" withBorder onClick={() => onOpenSession(toSession(session))} onKeyDown={(event) => { if (event.key === "Enter") onOpenSession(toSession(session)); }}>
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

function toSession(resource: SessionResource): Session {
  return {
    id: resource.id,
    title: resource.title,
    directory: resource.directory,
    projectID: resource.projectId,
    updatedAt: resource.updatedAt || resource.seenAt,
  };
}

function resourceName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}
