import { describe, expect, it } from "vitest";
import { mergeProjectResources, mergeSessionResources, projectActivityTime, sortProjectsByActivity } from "./resourceMerging";
import type { OpencodeProject, ProjectResource, SessionResource } from "./api";

describe("project activity time", () => {
  it("prefers lastActivityAt timestamp", () => {
    const project: OpencodeProject = {
      id: "p",
      worktree: "/w",
      lastActivityAt: "2026-06-24T12:34:13.803Z",
      lastActivityTime: 1,
      time: { initialized: 2, created: 3 },
    };
    expect(projectActivityTime(project)).toBe(Date.parse("2026-06-24T12:34:13.803Z"));
  });

  it("falls back to lastActivityTime", () => {
    const project: OpencodeProject = { id: "p", worktree: "/w", lastActivityTime: 12345, time: { initialized: 1, created: 2 } };
    expect(projectActivityTime(project)).toBe(12345);
  });

  it("falls back to time.initialized", () => {
    const project: OpencodeProject = { id: "p", worktree: "/w", time: { initialized: 7, created: 99 } };
    expect(projectActivityTime(project)).toBe(7);
  });

  it("falls back to time.created", () => {
    const project: OpencodeProject = { id: "p", worktree: "/w", time: { created: 42 } };
    expect(projectActivityTime(project)).toBe(42);
  });

  it("returns 0 when no timestamp is present", () => {
    expect(projectActivityTime({ id: "p", worktree: "/w" })).toBe(0);
  });
});

describe("sortProjectsByActivity", () => {
  it("sorts by activity time descending", () => {
    const projects: OpencodeProject[] = [
      { id: "old", worktree: "/old", lastActivityTime: 100 },
      { id: "new", worktree: "/new", lastActivityTime: 300 },
      { id: "mid", worktree: "/mid", lastActivityTime: 200 },
    ];
    expect(sortProjectsByActivity(projects).map((p) => p.id)).toEqual(["new", "mid", "old"]);
  });

  it("uses worktree localeCompare as a deterministic tiebreaker for equal timestamps", () => {
    const projects: OpencodeProject[] = [
      { id: "b", worktree: "/z" },
      { id: "a", worktree: "/a" },
      { id: "c", worktree: "/m" },
    ];
    expect(sortProjectsByActivity(projects).map((p) => p.worktree)).toEqual(["/a", "/m", "/z"]);
  });

  it("does not mutate the input array", () => {
    const projects: OpencodeProject[] = [
      { id: "a", worktree: "/a", lastActivityTime: 100 },
      { id: "b", worktree: "/b", lastActivityTime: 300 },
    ];
    const snapshot = projects.map((p) => p.id);
    sortProjectsByActivity(projects);
    expect(projects.map((p) => p.id)).toEqual(snapshot);
  });
});

describe("mergeProjectResources", () => {
  const deviceId = "dev_1";

  function project(partial: Partial<OpencodeProject> & { id: string; worktree: string }): OpencodeProject {
    return { ...partial };
  }

  function resource(partial: Partial<ProjectResource> & { id: string; directory: string }): ProjectResource {
    return {
      deviceId,
      ownerUserId: "u1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      ...partial,
    };
  }

  it("preserves the incoming order of backend projects", () => {
    const projects: OpencodeProject[] = [
      project({ id: "p_old", worktree: "/old", lastActivityAt: "2026-06-20T00:00:00Z" }),
      project({ id: "p_new", worktree: "/new", lastActivityAt: "2026-06-24T00:00:00Z" }),
      project({ id: "p_mid", worktree: "/mid", lastActivityAt: "2026-06-22T00:00:00Z" }),
    ];
    const merged = mergeProjectResources(projects, [], deviceId);
    expect(merged.map((p) => p.id)).toEqual(["p_old", "p_new", "p_mid"]);
  });

  it("appends resource-only projects sorted by activity time after backend projects", () => {
    const projects: OpencodeProject[] = [
      project({ id: "p_first", worktree: "/first", lastActivityAt: "2026-06-24T00:00:00Z" }),
      project({ id: "p_second", worktree: "/second", lastActivityAt: "2026-06-20T00:00:00Z" }),
    ];
    const resources: ProjectResource[] = [
      resource({ id: "r_mid", directory: "/shared-mid", lastSessionAt: "2026-06-22T00:00:00Z" }),
      resource({ id: "r_top", directory: "/shared-top", lastSessionAt: "2026-06-25T00:00:00Z" }),
    ];
    const merged = mergeProjectResources(projects, resources, deviceId);
    expect(merged.map((p) => p.worktree)).toEqual(["/first", "/second", "/shared-top", "/shared-mid"]);
  });

  it("deduplicates resources already present in backend projects by worktree", () => {
    const projects: OpencodeProject[] = [project({ id: "p1", worktree: "/existing", lastActivityTime: 500 })];
    const resources: ProjectResource[] = [
      resource({ id: "r1", directory: "/existing", lastSessionAt: "2026-06-25T00:00:00Z", opencodeProjectId: "p1" }),
    ];
    const merged = mergeProjectResources(projects, resources, deviceId);
    expect(merged.map((p) => p.worktree)).toEqual(["/existing"]);
    expect(merged[0]?.id).toBe("p1");
  });

  it("ignores resources for other devices", () => {
    const projects: OpencodeProject[] = [];
    const resources: ProjectResource[] = [
      resource({ id: "r1", directory: "/shared", deviceId: "other", lastSessionAt: "2026-06-25T00:00:00Z" }),
    ];
    expect(mergeProjectResources(projects, resources, deviceId)).toEqual([]);
  });

  it("sorts resource-only projects with mixed timestamp fallbacks", () => {
    const projects: OpencodeProject[] = [];
    const resources: ProjectResource[] = [
      resource({ id: "r_created", directory: "/created-only", createdAt: "2026-06-20T00:00:00Z", updatedAt: "2026-06-20T00:00:00Z" }),
      resource({ id: "r_session", directory: "/with-session", lastSessionAt: "2026-06-24T00:00:00Z", createdAt: "2026-06-20T00:00:00Z", updatedAt: "2026-06-20T00:00:00Z" }),
      resource({ id: "r_updated", directory: "/updated", updatedAt: "2026-06-22T00:00:00Z", createdAt: "2026-06-20T00:00:00Z" }),
    ];
    const merged = mergeProjectResources(projects, resources, deviceId);
    expect(merged.map((p) => p.worktree)).toEqual(["/with-session", "/updated", "/created-only"]);
  });
});

describe("mergeSessionResources", () => {
  it("gives resource-only shared sessions canonical activity time from updatedAt", () => {
    const resource: SessionResource = {
      id: "shared",
      deviceId: "dev_1",
      opencodeProjectId: "project_1",
      ownerUserId: "owner_1",
      accessRole: "viewer",
      seenAt: "2026-02-05T00:00:00Z",
      updatedAt: "2026-02-06T00:00:00Z",
    };

    expect(mergeSessionResources([], [resource], "dev_1", "project_1")).toMatchObject([{
      id: "shared",
      updatedAt: "2026-02-06T00:00:00Z",
      lastActivityTime: Date.parse("2026-02-06T00:00:00Z"),
    }]);
  });
});
