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
          pendingCounts={{}}
          projectResourcesByDirectory={{}}
          projects={[{ id: "proj_1", worktree: "/workspace/app" }]}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("app")).toBeInTheDocument();
    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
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
          pendingCounts={{}}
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
          pendingCounts={{}}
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

  it("triggers onSelect on Enter key press on main button", async () => {
    const onSelect = vi.fn();
    render(
      <MantineProvider>
        <RecentProjectsList
          currentPath=""
          onSelect={onSelect}
          onShareProject={vi.fn()}
          pendingCounts={{}}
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
