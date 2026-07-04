import { Button, Card, Group, Progress, Stack, TextInput, Title } from "@mantine/core";
import { OpencodeProject, ProjectResource } from "./api";
import { RecentProjectsList } from "./ProjectList";
import type { ProjectListMetrics } from "./ProjectList";

export function ProjectPanel({
  busy,
  currentPath,
  onOpen,
  onPathChange,
  onRefreshProjects,
  onRestartServe,
  onSelectProject,
  onShareProject,
  idleProjectPaths,
  onProjectListMetricsChange,
  pendingCounts,
  projects,
  projectResourcesByDirectory,
  refreshing,
  restartBusy,
  selectedDeviceId,
}: {
  busy: boolean;
  currentPath: string;
  onOpen: () => void;
  onPathChange: (value: string) => void;
  onRefreshProjects: () => void;
  onRestartServe: () => void;
  onSelectProject: (path: string) => void;
  onShareProject: (project: ProjectResource) => void;
  idleProjectPaths?: Set<string>;
  onProjectListMetricsChange?: (metrics: ProjectListMetrics) => void;
  pendingCounts: Record<string, number>;
  projects: OpencodeProject[];
  projectResourcesByDirectory: Record<string, ProjectResource>;
  refreshing?: boolean;
  restartBusy?: boolean;
  selectedDeviceId: string;
}) {
  return (
    <Card className="console-panel project-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md">
        <Title order={2} size="h4">Project</Title>
        <Group gap="xs" wrap="nowrap">
          <Button size="xs" variant="light" onClick={onRestartServe} disabled={!selectedDeviceId || !currentPath.trim()} loading={restartBusy}>Restart serve</Button>
          <Button size="xs" variant="light" onClick={onRefreshProjects}>Refresh projects</Button>
        </Group>
      </Group>
      {refreshing && <Progress aria-label="Refreshing projects" animated color="blue" mb="sm" radius="xl" size="xs" striped value={100} />}
      <Stack className="project-content" gap="sm">
        <RecentProjectsList projects={projects} currentPath={currentPath} idleProjectPaths={idleProjectPaths} pendingCounts={pendingCounts} onSelect={onSelectProject} onShareProject={onShareProject} onProjectListMetricsChange={onProjectListMetricsChange} projectResourcesByDirectory={projectResourcesByDirectory} />
        <Group className="project-open-row" gap="xs" align="flex-end" wrap="nowrap">
          <TextInput className="project-path-input" label="Project path" value={currentPath} onChange={(event) => onPathChange(event.currentTarget.value)} placeholder="/Users/you/project" />
          <Button className="project-open-button" variant="light" onClick={onOpen} disabled={!selectedDeviceId || !currentPath.trim()} loading={busy}>Open</Button>
        </Group>
      </Stack>
    </Card>
  );
}
