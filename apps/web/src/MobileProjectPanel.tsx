import { ComponentProps, useEffect, useRef } from "react";
import { ActionIcon, Box, Card, Group, Progress, ScrollArea, Stack, Text, Title, Tooltip } from "@mantine/core";
import { IconRefresh, IconRefreshDot, IconShare3, IconTrash } from "@tabler/icons-react";
import { isPiProjectWorkspaceKey, OpencodeProject, ProjectResource } from "./api";
import { canDeleteProject, canShare } from "./accessRoles";
import type { DeletableProject, ProjectListMetrics, ShareableProject } from "./ProjectList";
import { ProjectCardStatus } from "./projectCardStatus";
import { ProjectStatusBadge } from "./ProjectStatusBadge";

type MobileProjectPanelProps = {
  canRestartServe: boolean;
  currentPath: string;
  idleProjectPaths?: Set<string>;
  onProjectListMetricsChange?: (metrics: ProjectListMetrics) => void;
  onRefreshProjects: () => void;
  onRestartServe: () => void;
  onSelectProject: (path: string) => void;
  onShareProject: (project: ShareableProject) => void;
  onDeleteProject?: (project: DeletableProject) => void;
  projectStatusByPath: Record<string, ProjectCardStatus>;
  projectResourcesByDirectory: Record<string, ProjectResource>;
  projects: OpencodeProject[];
  refreshing?: boolean;
  restartBusy?: boolean;
  selectedDeviceId: string;
};

export function MobileProjectPanel({
  canRestartServe,
  currentPath,
  idleProjectPaths,
  onProjectListMetricsChange,
  onRefreshProjects,
  onRestartServe,
  onSelectProject,
  onShareProject,
  onDeleteProject,
  projectStatusByPath,
  projectResourcesByDirectory,
  projects,
  refreshing,
  restartBusy,
  selectedDeviceId,
}: MobileProjectPanelProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!onProjectListMetricsChange) return;
    const viewport = viewportRef.current;
    if (!viewport) {
      onProjectListMetricsChange({ cardHeight: 0, viewportHeight: 0, visibleCount: 1 });
      return;
    }
    const firstProject = viewport.querySelector<HTMLElement>("[data-project-key]");
    const viewportHeight = viewport.clientHeight || 0;
    const cardHeight = firstProject?.getBoundingClientRect().height || firstProject?.offsetHeight || 0;
    const visibleCount = Math.max(1, cardHeight > 0 ? Math.floor(viewportHeight / cardHeight) : 1);
    onProjectListMetricsChange({ cardHeight, viewportHeight, visibleCount });
  }, [onProjectListMetricsChange, projects]);

  return (
    <Card className="console-panel mobile-project-panel" shadow="sm" padding="lg" radius="xl" withBorder>
      <Group justify="space-between" mb="md" wrap="nowrap">
        <Title order={2} size="h4" className="mobile-panel-title">Project</Title>
        <Group gap={6} wrap="nowrap">
          <Tooltip label="Restart serve" openDelay={300} withArrow>
            <ActionIcon
              aria-label="Restart serve"
              size="md"
              variant="light"
              color="blue"
              disabled={!selectedDeviceId || !canRestartServe}
              loading={restartBusy}
              onClick={onRestartServe}
            >
              <IconRefreshDot size={18} stroke={2.1} />
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Refresh projects" openDelay={300} withArrow>
            <ActionIcon
              aria-label="Refresh projects"
              size="md"
              variant="light"
              color="blue"
              onClick={onRefreshProjects}
            >
              <IconRefresh size={18} stroke={2.1} />
            </ActionIcon>
          </Tooltip>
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
      <ScrollArea className="mobile-project-scroll-area" offsetScrollbars viewportRef={viewportRef}>
        <Stack gap="sm" pr="xs">
          {projects.length === 0 ? (
            <Box className="empty-state">
              <strong>No recent projects</strong>
              <span>Projects you open on this device will appear here.</span>
            </Box>
          ) : (
            projects.map((project) => {
              const active = project.worktree === currentPath.trim();
              const status = projectStatusByPath[project.worktree];
              const recentlyIdle = Boolean(!status && idleProjectPaths?.has(project.worktree));
              const resource = projectResourcesByDirectory[project.worktree];
              const role = resource?.accessRole || project.accessRole;
              const piProject = isPiProjectWorkspaceKey(project.worktree);
              const name = project.title?.trim() || projectDisplayName(project.worktree);
              const className = [
                "mobile-project-card",
                active ? "active" : "",
                role ? `role-${role}` : "",
              ].filter(Boolean).join(" ");
              return (
                <button
                  key={project.id || project.worktree}
                  type="button"
                  data-project-key={projectKey(project)}
                  className={className}
                  onClick={() => onSelectProject(project.worktree)}
                >
                  {role && <span className="mobile-project-role-watermark" aria-hidden="true">{role}</span>}
                  <Group justify="space-between" gap="sm" wrap="nowrap">
                    <Box className="mobile-project-main" miw={0}>
                      <Group gap={6} wrap="nowrap" className="mobile-project-title-group">
                        <Text className="mobile-project-name" fw={800} size="sm">{name}</Text>
                        {recentlyIdle && <span className="idle-notice-dot" aria-label="Recently idle" title="Recently idle" />}
                        {status && <ProjectStatusBadge status={status} mobile />}
                      </Group>
                      {!piProject && <Text className="mobile-project-path" size="xs" c="dimmed" lineClamp={2}>{project.worktree}</Text>}
                      <Text className="mobile-project-date" size="xs" c="dimmed" mt={4}>{formatProjectTime(project)}</Text>
                    </Box>
                    <Group gap={6} wrap="nowrap" className="mobile-project-side-actions">
                      {canShare(role) && (
                        <Tooltip label="Share project" openDelay={300} withArrow>
                          <ActionIcon
                            size="sm"
                            variant="subtle"
                            color="blue"
                            className="resource-share-button"
                            aria-label={`Share project ${name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              onShareProject(resource || { id: project.id, title: name, directory: "", accessRole: role });
                            }}
                          >
                            <IconShare3 size={16} stroke={2} />
                          </ActionIcon>
                        </Tooltip>
                      )}
                      {onDeleteProject && resource && canDeleteProject(role) && !piProject && resource.backendKind !== "pi" && (
                        <Tooltip label="Delete project" openDelay={300} withArrow>
                          <ActionIcon
                            size="sm"
                            variant="subtle"
                            color="red"
                            className="resource-delete-button"
                            aria-label={`Delete project ${name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              onDeleteProject({ id: resource.id, name, directory: resource.directory || project.worktree, accessRole: role });
                            }}
                          >
                            <IconTrash size={16} stroke={2} />
                          </ActionIcon>
                        </Tooltip>
                      )}
                    </Group>
                  </Group>
                </button>
              );
            })
          )}
        </Stack>
      </ScrollArea>
    </Card>
  );
}

function projectKey(project: OpencodeProject) {
  return project.id || project.worktree;
}

function projectDisplayName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

function formatProjectTime(project: OpencodeProject) {
  const time = Date.parse(project.lastActivityAt || "") || project.lastActivityTime || project.time?.initialized || project.time?.created || 0;
  if (!time) return "";
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export type MobileProjectPanelComponentProps = ComponentProps<typeof MobileProjectPanel>;
