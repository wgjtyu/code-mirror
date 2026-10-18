import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { MobileProjectPanel } from "./MobileProjectPanel";

const baseProps = {
  canRestartServe: true,
  currentPath: "/workspace/app",
  onRefreshProjects: vi.fn(),
  onRestartServe: vi.fn(),
  onSelectProject: vi.fn(),
  onShareProject: vi.fn(),
  projectStatusByPath: {},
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

  it("disables restart when no device is selected", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} selectedDeviceId="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });

  it("does not disable restart from an empty current path alone", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} currentPath="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeEnabled();
  });

  it("disables restart without device-level operate capability", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} canRestartServe={false} />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });

  it("enables restart for owner/operator/legacy device capability", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} currentPath="" canRestartServe />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeEnabled();
  });

  it("shows status badge for projects with active status", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} projectStatusByPath={{ "/workspace/app": { label: "Needs input 3", color: "orange", count: 3, kind: "attention", sessionIDs: ["a", "b", "c"], detail: "3 sessions waiting for input" } }} />
      </MantineProvider>,
    );

    expect(screen.getByText("Needs input 3")).toBeInTheDocument();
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

  it("renders delete action for an owned project and stops card navigation", async () => {
    const onSelectProject = vi.fn();
    const onDeleteProject = vi.fn();
    render(
      <MantineProvider>
        <MobileProjectPanel
          {...baseProps}
          onSelectProject={onSelectProject}
          onDeleteProject={onDeleteProject}
        />
      </MantineProvider>,
    );

    const deleteButton = screen.getByRole("button", { name: "Delete project app" });
    await userEvent.click(deleteButton);
    expect(onDeleteProject).toHaveBeenCalledWith(expect.objectContaining({
      id: "res_1",
      directory: "/workspace/app",
      accessRole: "owner",
    }));
    expect(onSelectProject).not.toHaveBeenCalled();
  });

  it("does not render delete action without an owner project", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} onDeleteProject={vi.fn()} projectResourcesByDirectory={{}} />
      </MantineProvider>,
    );

    expect(screen.queryByRole("button", { name: /Delete project/ })).not.toBeInTheDocument();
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

  it("keeps the refresh indicator slot mounted as refreshing changes", () => {
    const { container, rerender } = render(<MantineProvider><MobileProjectPanel {...baseProps} /></MantineProvider>);
    const slot = container.querySelector(".refresh-indicator-slot");

    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing projects")).not.toBeInTheDocument();

    rerender(<MantineProvider><MobileProjectPanel {...baseProps} refreshing /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "true");
    expect(slot).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByLabelText("Refreshing projects")).toBeInTheDocument();

    rerender(<MantineProvider><MobileProjectPanel {...baseProps} /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing projects")).not.toBeInTheDocument();
  });

  it("marks recently idle projects", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel {...baseProps} idleProjectPaths={new Set(["/workspace/lib"])} />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });

  it("hides recently idle dot when an active status is present for the same project", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel
          {...baseProps}
          idleProjectPaths={new Set(["/workspace/lib"])}
          projectStatusByPath={{ "/workspace/lib": { label: "Busy 1", color: "blue", count: 1, kind: "busy", sessionIDs: ["ses_x"], detail: "1 session busy" } }}
        />
      </MantineProvider>,
    );

    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
    expect(screen.getByText("Busy 1")).toBeInTheDocument();
  });

  it("shows accessible aria-label on status badge", () => {
    render(
      <MantineProvider>
        <MobileProjectPanel
          {...baseProps}
          projectStatusByPath={{ "/workspace/app": { label: "Retry 1", color: "red", count: 1, kind: "retry", sessionIDs: ["ses_x"], detail: "1 session retrying" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("1 session retrying")).toBeInTheDocument();
  });
});
