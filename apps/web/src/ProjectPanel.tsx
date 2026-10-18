import { ActionIcon, Button, Card, Group, Progress, Stack, TextInput, Title, Tooltip } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { OpencodeProject, ProjectResource } from "./api";
import { ProjectCardStatus } from "./projectCardStatus";
import { RecentProjectsList } from "./ProjectList";
import type { DeletableProject, ProjectListMetrics, ShareableProject } from "./ProjectList";

export function ProjectPanel({
  busy,
  canRestartServe,
  canOpenPath = true,
  currentPath,
  onOpen,
  onBack,
  onPathChange,
  onRefreshProjects,
  onRestartServe,
  onSelectProject,
  onShareProject,
  onDeleteProject,
  idleProjectPaths,
  onProjectListMetricsChange,
  projectStatusByPath,
  projects,
  projectResourcesByDirectory,
  refreshing,
  restartBusy,
  selectedDeviceId,
  title = "Project",
}: {
  busy: boolean;
  canRestartServe: boolean;
  canOpenPath?: boolean;
  currentPath: string;
  onOpen: () => void;
  onBack?: () => void;
  onPathChange: (value: string) => void;
  onRefreshProjects: () => void;
  onRestartServe: () => void;
  onSelectProject: (path: string) => void;
  onShareProject: (project: ShareableProject) => void;
  onDeleteProject?: (project: DeletableProject) => void;
  idleProjectPaths?: Set<string>;
  onProjectListMetricsChange?: (metrics: ProjectListMetrics) => void;
  projectStatusByPath: Record<string, ProjectCardStatus>;
  projects: OpencodeProject[];
  projectResourcesByDirectory: Record<string, ProjectResource>;
  refreshing?: boolean;
  restartBusy?: boolean;
  selectedDeviceId: string;
  title?: string;
}) {
  return (
    <Card className="console-panel project-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md">
        <Group gap="xs" wrap="nowrap">
          {onBack && (
            <Tooltip label="Back to devices" openDelay={300} withArrow>
              <ActionIcon aria-label="Back to devices" variant="subtle" onClick={onBack}>
                <IconArrowLeft size={18} stroke={2.1} />
              </ActionIcon>
            </Tooltip>
          )}
          <Title order={2} size="h4">{title}</Title>
        </Group>
        <Group gap="xs" wrap="nowrap">
          <Button size="xs" variant="light" onClick={onRestartServe} disabled={!selectedDeviceId || !canRestartServe} loading={restartBusy}>Restart serve</Button>
          <Button size="xs" variant="light" onClick={onRefreshProjects}>Refresh projects</Button>
        </Group>
      </Group>
      <Progress
        aria-hidden={!refreshing}
        aria-label={refreshing ? "Refreshing projects" : undefined}
        className="refresh-indicator-slot"
        data-refreshing={refreshing ? "true" : "false"}
        animated={refreshing}
        color="blue"
        mb="sm"
        radius="xl"
        size="xs"
        striped={refreshing}
        value={100}
      />
      <Stack className="project-content" gap="sm">
        <RecentProjectsList projects={projects} currentPath={currentPath} idleProjectPaths={idleProjectPaths} projectStatusByPath={projectStatusByPath} onSelect={onSelectProject} onShareProject={onShareProject} onDeleteProject={onDeleteProject} onProjectListMetricsChange={onProjectListMetricsChange} projectResourcesByDirectory={projectResourcesByDirectory} />
        {canOpenPath && (
          <Group className="project-open-row" gap="xs" align="flex-end" wrap="nowrap">
            <TextInput className="project-path-input" label="Project path" value={currentPath} onChange={(event) => onPathChange(event.currentTarget.value)} placeholder="/Users/you/project" />
            <Button className="project-open-button" variant="light" onClick={onOpen} disabled={!selectedDeviceId || !currentPath.trim()} loading={busy}>Open</Button>
          </Group>
        )}
      </Stack>
    </Card>
  );
}
