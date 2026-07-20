import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { ProjectPanel } from "./ProjectPanel";

const baseProps = {
  busy: false,
  currentPath: "/workspace/app",
  onOpen: vi.fn(),
  onPathChange: vi.fn(),
  onRefreshProjects: vi.fn(),
  onRestartServe: vi.fn(),
  onSelectProject: vi.fn(),
  onShareProject: vi.fn(),
  projectStatusByPath: {},
  projects: [],
  projectResourcesByDirectory: {},
  selectedDeviceId: "dev_1",
};

describe("ProjectPanel", () => {
  it("restarts the current opencode serve", async () => {
    const onRestartServe = vi.fn();
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} onRestartServe={onRestartServe} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Restart serve" }));

    expect(onRestartServe).toHaveBeenCalledTimes(1);
  });

  it("disables restart without a selected device or project path", () => {
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} currentPath="" selectedDeviceId="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });
});
