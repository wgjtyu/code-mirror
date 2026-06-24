import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { RecentProjectsList } from "./ProjectList";

describe("RecentProjectsList", () => {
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
});
