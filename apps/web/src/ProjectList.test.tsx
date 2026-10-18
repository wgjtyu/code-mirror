import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecentProjectsList } from "./ProjectList";

describe("RecentProjectsList", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks recently idle projects", () => {
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath="/workspace/app"
          idleProjectPaths={new Set(["/workspace/app"])}
          onSelect={vi.fn()}
          onShareProject={vi.fn()}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{}}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("app")).toBeInTheDocument();
    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });

  it("hides recently idle dot when an active status is present", () => {
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath="/workspace/app"
          idleProjectPaths={new Set(["/workspace/app"])}
          onSelect={vi.fn()}
          onShareProject={vi.fn()}
          projectStatusByPath={{ "/workspace/app": { label: "Needs input 2", color: "orange", count: 2, kind: "attention", sessionIDs: ["a", "b"], detail: "2 sessions waiting for input" } }}
          projectResourcesByDirectory={{}}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
    expect(screen.getByText("Needs input 2")).toBeInTheDocument();
    expect(screen.getByLabelText("2 sessions waiting for input")).toBeInTheDocument();
  });

  it("triggers onSelect when clicking project main button", async () => {
    const onSelect = vi.fn();
    const onShareProject = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={onSelect}
          onShareProject={onShareProject}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{
            "/workspace/app": { id: "res_1", deviceId: "dev_1", ownerUserId: "usr_1", directory: "/workspace/app", accessRole: "owner", createdAt: "", updatedAt: "" },
          }}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("app"));
    expect(onSelect).toHaveBeenCalledWith("/workspace/app");
    expect(onShareProject).not.toHaveBeenCalled();
  });

  it("triggers onShareProject when clicking share button without bubbling to onSelect", async () => {
    const onSelect = vi.fn();
    const onShareProject = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={onSelect}
          onShareProject={onShareProject}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{
            "/workspace/app": { id: "res_1", deviceId: "dev_1", ownerUserId: "usr_1", directory: "/workspace/app", accessRole: "owner", createdAt: "", updatedAt: "" },
          }}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Share project app" }));
    expect(onShareProject).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shares a Pi catalog project without a generic project resource", async () => {
    const onShareProject = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={vi.fn()}
          onShareProject={onShareProject}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{}}
          projects={[{ id: "pip_1", worktree: "pi-project:pip_1", title: "Pi project", accessRole: "owner" }]}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Share project Pi project" }));
    expect(onShareProject).toHaveBeenCalledWith({
      id: "pip_1",
      title: "Pi project",
      directory: "",
      accessRole: "owner",
    });
  });

  it("triggers onDeleteProject for an owned project without selecting it", async () => {
    const onSelect = vi.fn();
    const onDeleteProject = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={onSelect}
          onShareProject={vi.fn()}
          onDeleteProject={onDeleteProject}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{
            "/workspace/app": { id: "res_1", deviceId: "dev_1", ownerUserId: "usr_1", directory: "/workspace/app", accessRole: "owner", backendKind: "opencode", createdAt: "", updatedAt: "" },
          }}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Delete project app" }));
    expect(onDeleteProject).toHaveBeenCalledWith({
      id: "res_1",
      name: "app",
      directory: "/workspace/app",
      accessRole: "owner",
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("does not offer project deletion for Pi or shared projects", () => {
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={vi.fn()}
          onShareProject={vi.fn()}
          onDeleteProject={vi.fn()}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{}}
          projects={[
            { id: "pip_1", worktree: "pi-project:pip_1", title: "Pi project", accessRole: "owner" },
            { id: "proj_shared", worktree: "/workspace/shared", accessRole: "operator" },
          ]}
        />
      </MantineProvider>,
    );

    expect(screen.queryByRole("button", { name: /Delete project/ })).not.toBeInTheDocument();
  });

  it("triggers onSelect on Enter key press on main button", async () => {
    const onSelect = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={onSelect}
          onShareProject={vi.fn()}
          projectStatusByPath={{}}
          projectResourcesByDirectory={{}}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    const button = screen.getByText("app").closest("button");
    expect(button).toBeTruthy();
    button!.focus();
    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith("/workspace/app");
  });
});
