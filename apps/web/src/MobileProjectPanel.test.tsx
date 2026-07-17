import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { MobileProjectPanel } from "./MobileProjectPanel";

const baseProps = {
  currentPath: "/workspace/app",
  onRefreshProjects: vi.fn(),
  onRestartServe: vi.fn(),
  onSelectProject: vi.fn(),
  onShareProject: vi.fn(),
  pendingCounts: {},
  projects: [
    { id: "proj_1", worktree: "/workspace/app", vcs: "git", lastActivityAt: "2026-06-22T00:00:00Z" },
    { id: "proj_2", worktree: "/workspace/lib", vcs: undefined, lastActivityAt: "2026-06-20T00:00:00Z" },
  ],
  projectResourcesByDirectory: {
    "/workspace/app": {
      id: "res_1",
      deviceId: "dev_1",
      ownerUserId: "user_1",
      directory: "/workspace/app",
      accessRole: "owner",
      createdAt: "",
      updatedAt: "",
    },
  } as Record<string, import("./api").ProjectResource>,
  selectedDeviceId: "dev_1",
};

describe("MobileProjectPanel", () => {
  it("renders project names and paths", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} />
      </MantineProvider>,
    );

    expect(screen.getByText("app")).toBeInTheDocument();
    expect(screen.getByText("/workspace/app")).toBeInTheDocument();
    expect(screen.getByText("lib")).toBeInTheDocument();
    expect(screen.getByText("/workspace/lib")).toBeInTheDocument();
  });

  it("marks the active project card", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} />
      </MantineProvider>,
    );

    const activeCard = screen.getByText("app").closest("button");
    expect(activeCard).toHaveClass("active");
    const inactiveCard = screen.getByText("lib").closest("button");
    expect(inactiveCard).not.toHaveClass("active");
  });

  it("triggers onSelectProject when a project card is clicked", async () => {
    const onSelectProject = vi.fn();
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} onSelectProject={onSelectProject} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("lib"));
    expect(onSelectProject).toHaveBeenCalledTimes(1);
    expect(onSelectProject).toHaveBeenCalledWith("/workspace/lib");
  });

  it("triggers onRefreshProjects when refresh button is clicked", async () => {
    const onRefreshProjects = vi.fn();
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} onRefreshProjects={onRefreshProjects} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Refresh projects" }));
    expect(onRefreshProjects).toHaveBeenCalledTimes(1);
  });

  it("triggers onRestartServe when restart button is clicked", async () => {
    const onRestartServe = vi.fn();
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} onRestartServe={onRestartServe} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Restart serve" }));
    expect(onRestartServe).toHaveBeenCalledTimes(1);
  });

  it("disables restart when no device or no current path", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} selectedDeviceId="" currentPath="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });

  it("shows pending input badge for projects with pending interactions", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} pendingCounts={{ "/workspace/app": 3 }} />
      </MantineProvider>,
    );

    expect(screen.getByText("3 input")).toBeInTheDocument();
  });

  it("renders share button for projects the user can share", async () => {
    const onShareProject = vi.fn();
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} onShareProject={onShareProject} />
      </MantineProvider>,
    );

    const shareButton = screen.getByRole("button", { name: "Share project app" });
    expect(shareButton).toBeInTheDocument();
    await userEvent.click(shareButton);
    expect(onShareProject).toHaveBeenCalledTimes(1);
    expect(onShareProject.mock.calls[0][0].directory).toBe("/workspace/app");
  });

  it("does not render share button for projects without share access", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} projectResourcesByDirectory={{}} />
      </MantineProvider>,
    );

    expect(screen.queryByRole("button", { name: /Share project/ })).not.toBeInTheDocument();
  });

  it("renders the empty state when there are no projects", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} projects={[]} />
      </MantineProvider>,
    );

    expect(screen.getByText("No recent projects")).toBeInTheDocument();
  });

  it("shows a progress bar while refreshing", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} refreshing />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Refreshing projects")).toBeInTheDocument();
  });

  it("marks recently idle projects", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} idleProjectPaths={new Set(["/workspace/lib"])} />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });
});
