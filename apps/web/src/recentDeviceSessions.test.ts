import { describe, expect, it } from "vitest";
import { previewMessage, recentSessionCacheKeys, recentSessionCandidates } from "./recentDeviceSessions";
import { MessageBundle, ProjectResource, SessionResource } from "./api";

const now = Date.parse("2026-08-02T12:00:00Z");
const projects: ProjectResource[] = [{ id: "project", deviceId: "dev_1", ownerUserId: "user", directory: "/app", title: "App", createdAt: "", updatedAt: "" }];
const session = (id: string, extra: Partial<SessionResource> = {}): SessionResource => ({ id, deviceId: "dev_1", projectId: "project", ownerUserId: "user", directory: "/app", seenAt: "", parentState: "root", lastActivityTime: now - 1_000, ...extra });
const message = (id: string, time: number, parts: Array<Record<string, unknown>> = [{ type: "text", text: "hello" }]): MessageBundle => ({ info: { id, time, role: "assistant" }, parts });

describe("recent device sessions", () => {
  it("filters device, age, archived, and child sessions and resolves projects canonically", () => {
    const result = recentSessionCandidates("dev_1", [
      session("current"), session("old", { lastActivityTime: now - 30 * 24 * 60 * 60 * 1000 - 1 }),
      session("archived", { preferenceState: "archived" }), session("child", { parentID: "root" }),
      session("other-device", { deviceId: "dev_2" }), session("directory", { projectId: undefined }),
    ], now, projects);
    expect(result.map(({ id }) => id)).toEqual(["current", "directory"]);
    expect(recentSessionCandidates("dev_1", [session("boundary", { lastActivityTime: now - 30 * 24 * 60 * 60 * 1000 })], now, projects)).toHaveLength(1);
  });

  it("excludes parent aliases and explicit children but keeps unknown roots", () => {
    const result = recentSessionCandidates("dev_1", [
      session("parentID", { parentID: "root" }),
      session("parentId", { parentId: "root" }),
      session("parent_id", { parent_id: "root" }),
      session("child", { parentState: "child" }),
      session("unknown", { parentState: "unknown" }),
      session("legacy-root"),
    ], now, projects);
    expect(result.map(({ id }) => id)).toEqual(["legacy-root", "unknown"]);
  });

  it("treats sessions with no parent metadata as root sessions", () => {
    const missingParent = { ...session("missing") };
    delete missingParent.parentState;
    expect(recentSessionCandidates("dev_1", [missingParent], now, projects).map(({ id }) => id)).toEqual(["missing"]);
    expect(recentSessionCandidates("dev_1", [{ ...missingParent, id: "native_root" }], now, projects).map(({ id }) => id)).toEqual(["native_root"]);
    expect(recentSessionCandidates("dev_1", [{ ...missingParent, id: "native_unknown", parentState: "unknown" }], now, projects).map(({ id }) => id)).toEqual(["native_unknown"]);
    expect(recentSessionCandidates("dev_1", [session("root", { parentID: "" })], now, projects).map(({ id }) => id)).toEqual(["root"]);
  });

  it("only enriches authorized sessions with runtime metadata", () => {
    const result = recentSessionCandidates("dev_1", [session("same", { preferenceState: "archived", title: "Cloud", projectId: "project" })], now, projects, [session("same", { title: "Runtime" }), session("new")]);
    expect(result.map(({ id }) => id)).toEqual(["new"]);
    const enriched = recentSessionCandidates("dev_1", [session("same", { title: "Cloud" })], now, projects, [session("same", { title: "Runtime", projectId: "other", preferenceState: "starred", parentState: "root" })]);
    expect(enriched[0]).toMatchObject({ id: "same", title: "Runtime", projectId: "project" });
  });

  it("includes Pi catalog sessions that are not in the global session resource list", () => {
    const piSession = { ...session("native_catalog"), parentState: "unknown" as const };
    expect(recentSessionCandidates("dev_1", [], now, projects, [piSession]).map(({ id }) => id)).toEqual(["native_catalog"]);
  });

  it("keeps sessions scoped when aggregating multiple devices", () => {
    const otherProjects: ProjectResource[] = [
      ...projects,
      { ...projects[0], id: "project-2", deviceId: "dev_2", directory: "/app-2" },
    ];
    const sessions = [
      session("dev-1-session"),
      { ...session("dev-2-session"), deviceId: "dev_2", projectId: "project-2", directory: "/app-2" },
    ];
    expect(recentSessionCandidates("dev_1", sessions, now, otherProjects).map(({ id }) => id)).toEqual(["dev-1-session"]);
    expect(recentSessionCandidates("dev_2", sessions, now, otherProjects).map(({ id }) => id)).toEqual(["dev-2-session"]);
  });

  it("uses message time for activity and stable project/id tie breaks", () => {
    const result = recentSessionCandidates("dev_1", [session("b"), session("a")], now, projects, [], {
      "dev_1:a": [message("new", now - 10)],
      "dev_1:b": [message("newer", now - 20)],
    });
    expect(result.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(recentSessionCandidates("dev_1", [session("b"), session("a")], now, projects).map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("creates safe previews", () => {
    expect(previewMessage(message("text", now, [{ type: "text", text: "plain text" }])).text).toBe("plain text");
    expect(previewMessage(message("unsafe", now, [{ type: "tool", tool: "shell", input: "/secret/file", output: "secret" }, { type: "file", path: "/secret/file", content: "secret" }])).text).not.toMatch(/secret|file|shell/);
    expect(previewMessage().text).toBe("No recent message");
    expect(previewMessage(message("reasoning", now, [{ type: "reasoning", text: "private reasoning" }])).text).not.toContain("private reasoning");
    expect(previewMessage({ info: { id: "compact", time: now, role: "compaction" }, parts: [{ type: "compaction", summary: "Earlier work summarized" }] })).toMatchObject({ text: "Earlier work summarized", role: "Compaction" });
    expect(recentSessionCacheKeys("dev_1", [session("archived", { preferenceState: "archived" }), session("ok")], projects)).toEqual(["dev_1:ok"]);
  });

  it("uses observed activity per device and never uses seenAt", () => {
    const old = session("old", {
      lastActivityTime: now - 31 * 24 * 60 * 60 * 1000,
      seenAt: new Date(now).toISOString(),
    });
    const result = recentSessionCandidates(
      "dev_1",
      [old, session("other")],
      now,
      projects,
      [],
      {},
      { "dev_1:old": now - 1_000, "dev_2:other": now },
    );
    expect(result.map(({ id }) => id)).toEqual(["old", "other"]);
    expect(
      recentSessionCandidates("dev_1", [old], now, projects, [], {}, {
        "dev_2:old": now,
      }),
    ).toEqual([]);
  });
});
