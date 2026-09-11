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

  it("sorts Pi projects using their initialized timestamp", () => {
    const projects: OpencodeProject[] = [
      { id: "pi_old", worktree: "pi-project:old", time: { initialized: 100 } },
      { id: "pi_new", worktree: "pi-project:new", time: { initialized: 300 } },
    ];
    expect(sortProjectsByActivity(projects).map((p) => p.id)).toEqual(["pi_new", "pi_old"]);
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
  function resource(partial: Partial<SessionResource> & { id: string }): SessionResource {
    return {
      deviceId: "dev_1",
      opencodeProjectId: "project_1",
      ownerUserId: "owner_1",
      accessRole: "viewer",
      seenAt: "2026-02-05T00:00:00Z",
      ...partial,
    };
  }

  it("uses raw descending IDs to match the Cloud tie-breaker", () => {
    const sessions = [
      { id: "pis_A", lastActivityTime: 100 },
      { id: "pis_a", lastActivityTime: 100 },
      { id: "pis_-", lastActivityTime: 100 },
    ];

    expect(mergeSessionResources(sessions, [], "dev_1", "project_1").map((session) => session.id)).toEqual([
      "pis_a",
      "pis_A",
      "pis_-",
    ]);
  });

  it("keeps fresh catalog metadata when a resource has the same activity time", () => {
    const time = Date.parse("2026-02-02T00:00:00Z");
    const sessions = [{ id: "pis_equal", title: "Fresh title", updatedAt: "2026-02-02T00:00:00Z", lastActivityTime: time }];
    const resources = [resource({ id: "pis_equal", title: "Stale title", updatedAt: "2026-02-02T00:00:00Z" })];

    expect(mergeSessionResources(sessions, resources, "dev_1", "project_1")[0]).toMatchObject({
      title: "Fresh title",
      updatedAt: "2026-02-02T00:00:00Z",
      lastActivityTime: time,
    });
  });

  it("preserves distinct canonical activity times when matching resources share seenAt", () => {
    const sessions = [
      { id: "first", lastActivityTime: Date.parse("2026-02-01T00:00:00Z") },
      { id: "second", lastActivityTime: Date.parse("2026-02-02T00:00:00Z") },
    ];
    const resources = [resource({ id: "first" }), resource({ id: "second" })];

    expect(mergeSessionResources(sessions, resources, "dev_1", "project_1").map((session) => session.lastActivityTime)).toEqual([
      Date.parse("2026-02-01T00:00:00Z"),
      Date.parse("2026-02-02T00:00:00Z"),
    ]);
  });

  it("preserves an existing session's canonical time.updated over resource seenAt", () => {
    const session = { id: "existing", time: { updated: 1_770_000_000 } };
    const merged = mergeSessionResources([session], [resource({ id: "existing" })], "dev_1", "project_1");

    expect(merged[0]).toMatchObject({
      id: "existing",
      lastActivityTime: 1_770_000_000_000,
    });
  });

  it("gives resource-only shared sessions canonical activity time from updatedAt", () => {
    const sharedResource = resource({ id: "shared", updatedAt: "2026-02-06T00:00:00Z" });

    expect(mergeSessionResources([], [sharedResource], "dev_1", "project_1")).toMatchObject([{
      id: "shared",
      updatedAt: "2026-02-06T00:00:00Z",
      lastActivityTime: Date.parse("2026-02-06T00:00:00Z"),
    }]);
  });

  it("prefers resource lastActivityTime for resource-only shared sessions", () => {
    const sharedResource = resource({
      id: "shared",
      lastActivityTime: Date.parse("2026-02-07T00:00:00Z"),
      updatedAt: "2026-02-06T00:00:00Z",
    });
    const newerSharedResource = resource({
      id: "newer-shared",
      lastActivityTime: Date.parse("2026-02-08T00:00:00Z"),
      updatedAt: "2026-02-01T00:00:00Z",
    });

    expect(mergeSessionResources([], [sharedResource, newerSharedResource], "dev_1", "project_1")).toMatchObject([
      { id: "newer-shared", lastActivityTime: Date.parse("2026-02-08T00:00:00Z") },
      {
        id: "shared",
        seenAt: "2026-02-05T00:00:00Z",
        lastActivityTime: Date.parse("2026-02-07T00:00:00Z"),
      },
    ]);
  });

  it("falls back from invalid canonical values", () => {
    const session = { id: "existing", lastActivityTime: 0, updatedAt: "invalid" };
    const matchingResource = resource({
      id: "existing",
      lastActivityTime: 0,
      updatedAt: "invalid",
      seenAt: "2026-02-04T00:00:00Z",
    });
    const resourceOnly = resource({
      id: "shared",
      lastActivityTime: 0,
      updatedAt: "invalid",
      seenAt: "2026-02-03T00:00:00Z",
    });

    expect(mergeSessionResources([session], [matchingResource, resourceOnly], "dev_1", "project_1")).toMatchObject([
      { id: "existing" },
      { id: "shared" },
    ]);
    expect(mergeSessionResources([session], [matchingResource, resourceOnly], "dev_1", "project_1").some((item) => item.lastActivityTime)).toBe(false);
  });

  it("matches Pi resources by canonical project ID and promotes only newer activity", () => {
    const sessions = [
      { id: "pis_newer", title: "Already new", lastActivityTime: 200_000_000_000 },
      { id: "pis_older", title: "Old title", lastActivityTime: 100_000_000_000 },
    ];
    const resources = [resource({
      id: "pis_older",
      opencodeProjectId: "",
      projectId: "pip_project",
      title: "Current title",
      updatedAt: "1979-07-05T05:20:00.000Z",
      lastActivityTime: 300_000_000_000,
    })];

    expect(mergeSessionResources(sessions, resources, "dev_1", "pip_project")).toMatchObject([
      { id: "pis_older", title: "Current title", lastActivityTime: 300_000_000_000 },
      { id: "pis_newer", title: "Already new", lastActivityTime: 200_000_000_000 },
    ]);
  });

  it("does not let an older Pi resource regress session metadata", () => {
    const sessions = [{
      id: "pis_current",
      title: "Current title",
      updatedAt: "2026-09-11T12:00:00Z",
      lastActivityTime: Date.parse("2026-09-11T12:00:00Z"),
    }];
    const resources = [resource({
      id: "pis_current",
      opencodeProjectId: "",
      projectId: "pip_project",
      title: "Stale title",
      updatedAt: "2026-09-10T12:00:00Z",
      lastActivityTime: Date.parse("2026-09-10T12:00:00Z"),
    })];

    expect(mergeSessionResources(sessions, resources, "dev_1", "pip_project")).toMatchObject([{
      id: "pis_current",
      title: "Current title",
      updatedAt: "2026-09-11T12:00:00Z",
      lastActivityTime: Date.parse("2026-09-11T12:00:00Z"),
    }]);
  });
});
