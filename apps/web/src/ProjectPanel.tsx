import { useEffect, useRef, useState } from "react";
import { ActionIcon, Button, Card, Group, Progress, Stack, TextInput, Title, Tooltip } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { DeviceProject, ProjectResource } from "./api";
import { ProjectCardStatus } from "./projectCardStatus";
import { RecentProjectsList } from "./ProjectList";
import type { DeletableProject, ProjectListMetrics, ShareableProject } from "./ProjectList";

const PATH_PERSIST_DELAY_MS = 250;

// ProjectPathInput 自己保存输入草稿，只在停顿后或打开项目时写入全局状态。
// 每个按键都写全局状态会让整个控制台重新渲染，中文输入法编辑时明显卡顿。
function ProjectPathInput({
  busy,
  currentPath,
  onOpen,
  onPathChange,
  selectedDeviceId,
}: {
  busy: boolean;
  currentPath: string;
  onOpen: (path: string) => void;
  onPathChange: (value: string) => void;
  selectedDeviceId: string;
}) {
  const [value, setValue] = useState(currentPath);
  const valueRef = useRef(value);
  valueRef.current = value;
  // 记录最后一次写入全局状态的值，用来区分外部项目切换和本组件的防抖写回。
  const lastPersistedRef = useRef(currentPath);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (currentPath === lastPersistedRef.current) return;
    lastPersistedRef.current = currentPath;
    valueRef.current = currentPath;
    setValue(currentPath);
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
  }, [currentPath]);

  useEffect(() => () => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
  }, []);

  function persist(next: string) {
    lastPersistedRef.current = next;
    onPathChange(next);
  }

  function flush() {
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (valueRef.current !== lastPersistedRef.current) persist(valueRef.current);
  }

  function handleChange(next: string) {
    valueRef.current = next;
    setValue(next);
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      persist(valueRef.current);
    }, PATH_PERSIST_DELAY_MS);
  }

  return (
    <Group className="project-open-row" gap="xs" align="flex-end" wrap="nowrap">
      <TextInput
        className="project-path-input"
        label="Project path"
        value={value}
        onBlur={flush}
        onChange={(event) => handleChange(event.currentTarget.value)}
        placeholder="/Users/you/project"
      />
      <Button
        className="project-open-button"
        variant="light"
        onClick={() => {
          flush();
          onOpen(valueRef.current);
        }}
        disabled={!selectedDeviceId || !value.trim()}
        loading={busy}
      >
        Open
      </Button>
    </Group>
  );
}

export function ProjectPanel({
  busy,
  canOpenPath = true,
  currentPath,
  onOpen,
  onBack,
  onPathChange,
  onRefreshProjects,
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
  canOpenPath?: boolean;
  currentPath: string;
  onOpen: (path: string) => void;
  onBack?: () => void;
  onPathChange: (value: string) => void;
  onRefreshProjects: () => void;
  onSelectProject: (path: string) => void;
  onShareProject: (project: ShareableProject) => void;
  onDeleteProject?: (project: DeletableProject) => void;
  idleProjectPaths?: Set<string>;
  onProjectListMetricsChange?: (metrics: ProjectListMetrics) => void;
  projectStatusByPath: Record<string, ProjectCardStatus>;
  projects: DeviceProject[];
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
          <ProjectPathInput
            busy={busy}
            currentPath={currentPath}
            onOpen={onOpen}
            onPathChange={onPathChange}
            selectedDeviceId={selectedDeviceId}
          />
        )}
      </Stack>
    </Card>
  );
}
