import { ActionIcon, Box, Stack, Text, Tooltip } from "@mantine/core";
import { IconGitBranch, IconShare3 } from "@tabler/icons-react";
import { OpencodeProject, ProjectResource } from "./api";
import { canShare } from "./accessRoles";

export function RecentProjectsList({
  projects,
  currentPath,
  pendingCounts,
  onSelect,
  onShareProject,
  projectResourcesByDirectory,
}: {
  projects: OpencodeProject[];
  currentPath: string;
  pendingCounts: Record<string, number>;
  onSelect: (path: string) => void;
  onShareProject: (project: ProjectResource) => void;
  projectResourcesByDirectory: Record<string, ProjectResource>;
}) {
  return (
    <Box className="recent-projects-list">
      {projects.length === 0 ? (
        <Text size="xs" c="dimmed">No recent opencode projects found. Enter a path manually.</Text>
      ) : (
        <Stack gap={6}>
          {projects.map((project) => {
            const active = project.worktree === currentPath.trim();
            const pendingCount = pendingCounts[project.worktree] || 0;
            const resource = projectResourcesByDirectory[project.worktree];
            const role = resource?.accessRole;
            const name = projectDisplayName(project.worktree);
            const className = ["recent-project", active ? "active" : "", role ? `role-${role}` : ""].filter(Boolean).join(" ");
            return (
              <div key={project.id || project.worktree} role="button" tabIndex={0} className={className} onClick={() => onSelect(project.worktree)} onKeyDown={(event) => { if (event.key === "Enter") onSelect(project.worktree); }}>
                <div className="recent-project-topline">
                  <strong className="recent-project-name">{name}</strong>
                  <small className="recent-project-date">{formatProjectTime(project)}</small>
                </div>
                <div className="recent-project-path-row">
                  <Tooltip label={project.worktree} openDelay={400} withArrow>
                    <small className="recent-project-path">{project.worktree}</small>
                  </Tooltip>
                </div>
                <div className="recent-project-meta">
                  <span className="recent-project-meta-left">
                    {role && <span className="project-role-chip">{role}</span>}
                    {project.vcs && (
                      <Tooltip label={`${project.vcs} repository`} openDelay={300} withArrow>
                        <span className="project-icon-chip" aria-label={`${project.vcs} repository`}><IconGitBranch size={15} stroke={2} /></span>
                      </Tooltip>
                    )}
                    {pendingCount > 0 && <span className="project-pending-chip">{pendingCount}</span>}
                  </span>
                  {canShare(role) && (
                    <Tooltip label="Share project" openDelay={300} withArrow>
                      <ActionIcon size="sm" variant="subtle" className="project-share-button" aria-label={`Share project ${name}`} onClick={(event) => { event.stopPropagation(); onShareProject(resource); }}>
                        <IconShare3 size={16} stroke={2} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })}
        </Stack>
      )}
    </Box>
  );
}

function projectDisplayName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

function formatProjectTime(project: OpencodeProject) {
  const time = project.time?.initialized || project.time?.created || 0;
  if (!time) return "";
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
