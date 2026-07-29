import { describe, expect, it } from "vitest";
import { OpencodeProject } from "./api";
import { promoteIdleProjects } from "./idleProjectPromotion";

const metrics = { viewportHeight: 160, cardHeight: 80, visibleCount: 2 };

describe("promoteIdleProjects", () => {
  it("promotes only the latest visible range of idle projects and reaches a fixed point", () => {
    const projects = [project("a"), project("b"), project("c"), project("d")];
    const idleProjectTimes = new Map([
      ["/workspace/a", 1],
      ["/workspace/b", 2],
      ["/workspace/c", 3],
      ["/workspace/d", 4],
    ]);

    const first = promoteIdleProjects(projects, idleProjectTimes, metrics);
    const second = promoteIdleProjects(first.projects, idleProjectTimes, metrics);

    expect(first.projects.map((item) => item.id)).toEqual(["d", "c", "a", "b"]);
    expect(first.moves.map((move) => move.projectKey)).toEqual(["d", "c"]);
    expect(second.projects.map((item) => item.id)).toEqual(["d", "c", "a", "b"]);
    expect(second.moves).toEqual([]);
  });

  it("uses original project order to break equal idle activity times", () => {
    const projects = [project("visible"), project("old"), project("tie-a"), project("tie-b")];
    const idleProjectTimes = new Map([
      ["/workspace/old", 1],
      ["/workspace/tie-a", 10],
      ["/workspace/tie-b", 10],
    ]);

    const result = promoteIdleProjects(projects, idleProjectTimes, metrics);

    expect(result.projects.map((item) => item.id)).toEqual(["tie-a", "tie-b", "visible", "old"]);
    expect(result.moves.map((move) => move.projectKey)).toEqual(["tie-a", "tie-b"]);
  });
});

function project(id: string): OpencodeProject {
  return { id, worktree: `/workspace/${id}` };
}
