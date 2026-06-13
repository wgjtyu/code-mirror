import { Badge, Box, Stack, Text } from "@mantine/core";
import { OpencodeProject } from "./api";

export function RecentProjectsList({
  projects,
  currentPath,
  pendingCounts,
  onSelect,
}: {
  projects: OpencodeProject[];
  currentPath: string;
  pendingCounts: Record<string, number>;
  onSelect: (path: string) => void;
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
            return (
              <button key={project.id || project.worktree} type="button" className={active ? "recent-project active" : "recent-project"} onClick={() => onSelect(project.worktree)}>
                <span>
                  <strong>{projectDisplayName(project.worktree)}</strong>
                  <small>{project.worktree}</small>
                </span>
                <span className="recent-project-meta">
                  {pendingCount > 0 && <Badge color="orange" variant="filled" size="xs">{pendingCount}</Badge>}
                  {project.vcs && <Badge color="gray" variant="light" size="xs">{project.vcs}</Badge>}
                  {active && <Badge color="blue" variant="filled" size="xs">current</Badge>}
                  <small>{formatProjectTime(project)}</small>
                </span>
              </button>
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
