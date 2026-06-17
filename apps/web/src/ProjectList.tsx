import { Badge, Box, Button, Stack, Text, Tooltip } from "@mantine/core";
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
            return (
              <div key={project.id || project.worktree} role="button" tabIndex={0} className={active ? "recent-project active" : "recent-project"} onClick={() => onSelect(project.worktree)} onKeyDown={(event) => { if (event.key === "Enter") onSelect(project.worktree); }}>
                <span>
                  <strong className="recent-project-name">{projectDisplayName(project.worktree)}</strong>
                  <Tooltip label={project.worktree} openDelay={400} withArrow>
                    <small className="recent-project-path">{project.worktree}</small>
                  </Tooltip>
                </span>
                <span className="recent-project-meta">
                  {pendingCount > 0 && <Badge color="orange" variant="filled" size="xs">{pendingCount}</Badge>}
                  {resource?.accessRole && <Badge color={resource.accessRole === "owner" ? "green" : resource.accessRole === "operator" ? "blue" : "gray"} variant="light" size="xs">{resource.accessRole}</Badge>}
                  {project.vcs && <Badge color="gray" variant="light" size="xs">{project.vcs}</Badge>}
                  {active && <Badge color="blue" variant="filled" size="xs">current</Badge>}
                  {canShare(resource?.accessRole) && <Button size="compact-xs" variant="subtle" aria-label={`Share project ${projectDisplayName(project.worktree)}`} onClick={(event) => { event.stopPropagation(); onShareProject(resource); }}>Share</Button>}
                  <small>{formatProjectTime(project)}</small>
                </span>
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
