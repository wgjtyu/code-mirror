import { useEffect, useRef } from "react";
import { ActionIcon, Box, Stack, Text, Tooltip } from "@mantine/core";
import { IconGitBranch, IconShare3 } from "@tabler/icons-react";
import { OpencodeProject, ProjectResource } from "./api";
import { canShare } from "./accessRoles";

export function RecentProjectsList({
  projects,
  currentPath,
  idleProjectPaths,
  pendingCounts,
  onSelect,
  onShareProject,
  onVisibleProjectKeysChange,
  projectResourcesByDirectory,
}: {
  projects: OpencodeProject[];
  currentPath: string;
  idleProjectPaths?: Set<string>;
  pendingCounts: Record<string, number>;
  onSelect: (path: string) => void;
  onShareProject: (project: ProjectResource) => void;
  onVisibleProjectKeysChange?: (keys: string[]) => void;
  projectResourcesByDirectory: Record<string, ProjectResource>;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!onVisibleProjectKeysChange) return;
    const list = listRef.current;
    if (!list || !("IntersectionObserver" in window)) {
      onVisibleProjectKeysChange(projects.map(projectKey));
      return;
    }
    const visibleKeys = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.projectKey || "";
        if (!key) continue;
        if (entry.isIntersecting) visibleKeys.add(key);
        else visibleKeys.delete(key);
      }
      onVisibleProjectKeysChange([...visibleKeys]);
    }, { root: list, rootMargin: "80px 0px", threshold: 0 });
    const elements = Array.from(list.querySelectorAll<HTMLElement>("[data-project-key]"));
    for (const element of elements) observer.observe(element);
    return () => observer.disconnect();
  }, [onVisibleProjectKeysChange, projects]);

  return (
    <Box className="recent-projects-list" ref={listRef}>
      {projects.length === 0 ? (
        <Text size="xs" c="dimmed">No recent opencode projects found. Enter a path manually.</Text>
      ) : (
        <Stack gap={6}>
          {projects.map((project) => {
            const active = project.worktree === currentPath.trim();
            const pendingCount = pendingCounts[project.worktree] || 0;
            const recentlyIdle = Boolean(idleProjectPaths?.has(project.worktree));
            const resource = projectResourcesByDirectory[project.worktree];
            const role = resource?.accessRole;
            const name = projectDisplayName(project.worktree);
            const className = ["recent-project", active ? "active" : "", role ? `role-${role}` : ""].filter(Boolean).join(" ");
            return (
              <div key={project.id || project.worktree} data-project-key={projectKey(project)} role="button" tabIndex={0} className={className} onClick={() => onSelect(project.worktree)} onKeyDown={(event) => { if (event.key === "Enter") onSelect(project.worktree); }}>
                {role && <span className="project-role-watermark" aria-hidden="true">{role}</span>}
                <div className="recent-project-topline">
                  <span className="recent-project-title-group">
                    {project.vcs && (
                      <Tooltip label={`${project.vcs} repository`} openDelay={300} withArrow>
                        <span className="project-git-icon" aria-label={`${project.vcs} repository`}><IconGitBranch size={16} stroke={2} /></span>
                      </Tooltip>
                    )}
                    <strong className="recent-project-name">{name}</strong>
                    {recentlyIdle && <span className="idle-notice-dot" aria-label="Recently idle" title="Recently idle" />}
                    {pendingCount > 0 && <span className="project-pending-chip">{pendingCount}</span>}
                  </span>
                  <span className="recent-project-actions">
                    <small className="recent-project-date">{formatProjectTime(project)}</small>
                    {canShare(role) && (
                      <Tooltip label="Share project" openDelay={300} withArrow>
                        <ActionIcon size="sm" variant="subtle" className="resource-share-button" aria-label={`Share project ${name}`} onClick={(event) => { event.stopPropagation(); onShareProject(resource); }}>
                          <IconShare3 size={16} stroke={2} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </span>
                </div>
                <div className="recent-project-path-row">
                  <Tooltip label={project.worktree} openDelay={400} withArrow>
                    <small className="recent-project-path">{project.worktree}</small>
                  </Tooltip>
                </div>
              </div>
            );
          })}
        </Stack>
      )}
    </Box>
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
