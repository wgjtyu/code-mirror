import { useEffect, useRef } from "react";
import { ActionIcon, Box, Stack, Text, Tooltip } from "@mantine/core";
import { IconGitBranch, IconShare3, IconTrash } from "@tabler/icons-react";
import { isPiProjectWorkspaceKey, OpencodeProject, ProjectResource, ResourceAccessRole } from "./api";
import { canDeleteProject, canShare } from "./accessRoles";
import { ProjectCardStatus } from "./projectCardStatus";
import { ProjectStatusBadge } from "./ProjectStatusBadge";

export function RecentProjectsList({
  projects,
  currentPath,
  idleProjectPaths,
  projectStatusByPath,
  onSelect,
  onShareProject,
  onDeleteProject,
  onProjectListMetricsChange,
  projectResourcesByDirectory,
}: {
  projects: OpencodeProject[];
  currentPath: string;
  idleProjectPaths?: Set<string>;
  projectStatusByPath: Record<string, ProjectCardStatus>;
  onSelect: (path: string) => void;
  onShareProject: (project: ShareableProject) => void;
  onDeleteProject?: (project: DeletableProject) => void;
  onProjectListMetricsChange?: (metrics: ProjectListMetrics) => void;
  projectResourcesByDirectory: Record<string, ProjectResource>;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!onProjectListMetricsChange) return;
    const list = listRef.current;
    if (!list) {
      onProjectListMetricsChange({ cardHeight: 0, viewportHeight: 0, visibleCount: 1 });
      return;
    }
    const firstProject = list.querySelector<HTMLElement>("[data-project-key]");
    const viewportHeight = list.clientHeight || 0;
    const cardHeight = firstProject?.getBoundingClientRect().height || firstProject?.offsetHeight || 0;
    const visibleCount = Math.max(1, cardHeight > 0 ? Math.floor(viewportHeight / cardHeight) : 1);
    onProjectListMetricsChange({ cardHeight, viewportHeight, visibleCount });
  }, [onProjectListMetricsChange, projects]);

  return (
    <Box className="recent-projects-list" ref={listRef}>
      {projects.length === 0 ? (
        <Text size="xs" c="dimmed">No recent opencode projects found. Enter a path manually.</Text>
      ) : (
        <Stack gap={6}>
          {projects.map((project) => {
            const active = project.worktree === currentPath.trim();
            const status = projectStatusByPath[project.worktree];
            const recentlyIdle = Boolean(!status && idleProjectPaths?.has(project.worktree));
            const resource = projectResourcesByDirectory[project.worktree];
            const role = resource?.accessRole || project.accessRole;
            const piProject = isPiProjectWorkspaceKey(project.worktree);
            const name = project.title?.trim() || projectDisplayName(project.worktree);
            const className = ["recent-project", active ? "active" : "", role ? `role-${role}` : ""].filter(Boolean).join(" ");
            return (
              <div key={project.id || project.worktree} data-project-key={projectKey(project)} className={className}>
                {role && <span className="project-role-watermark" aria-hidden="true">{role}</span>}
                <div className="recent-project-topline">
                  <button type="button" className="recent-project-main-button" onClick={() => onSelect(project.worktree)}>
                    <span className="recent-project-title-group">
                      {project.vcs && (
                        <Tooltip label={`${project.vcs} repository`} openDelay={300} withArrow>
                          <span className="project-git-icon" aria-label={`${project.vcs} repository`}><IconGitBranch size={16} stroke={2} /></span>
                        </Tooltip>
                      )}
                      <strong className="recent-project-name">{name}</strong>
                      {recentlyIdle && <span className="idle-notice-dot" aria-label="Recently idle" title="Recently idle" />}
                      {status && <ProjectStatusBadge status={status} />}
                    </span>
                    {!piProject && (
                      <span className="recent-project-path-row">
                        <Tooltip label={project.worktree} openDelay={400} withArrow>
                          <small className="recent-project-path">{project.worktree}</small>
                        </Tooltip>
                      </span>
                    )}
                  </button>
                  <span className="recent-project-actions">
                    <small className="recent-project-date">{formatProjectTime(project)}</small>
                    {canShare(role) && (
                      <Tooltip label="Share project" openDelay={300} withArrow>
                        <ActionIcon size="sm" variant="subtle" className="resource-share-button" aria-label={`Share project ${name}`} onClick={(event) => {
                          event.stopPropagation();
                          onShareProject(resource || { id: project.id, title: name, directory: "", accessRole: role });
                        }}>
                          <IconShare3 size={16} stroke={2} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {onDeleteProject && resource && canDeleteProject(role) && !piProject && resource.backendKind !== "pi" && (
                      <Tooltip label="Delete project" openDelay={300} withArrow>
                        <ActionIcon size="sm" variant="subtle" color="red" className="resource-delete-button" aria-label={`Delete project ${name}`} onClick={(event) => {
                          event.stopPropagation();
                          onDeleteProject({ id: resource.id, name, directory: resource.directory || project.worktree, accessRole: role });
                        }}>
                          <IconTrash size={16} stroke={2} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </Stack>
      )}
    </Box>
  );
}

export type ShareableProject = {
  id: string;
  title?: string;
  directory?: string;
  accessRole?: ResourceAccessRole;
};

export type DeletableProject = {
  id: string;
  name: string;
  directory: string;
  accessRole?: ResourceAccessRole;
};

export type ProjectListMetrics = {
  cardHeight: number;
  viewportHeight: number;
  visibleCount: number;
};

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
