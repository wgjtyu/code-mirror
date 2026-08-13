import { describe, expect, it } from "vitest";
import { matchesRoutedRoute } from "./App";
import { parseRoute } from "./routes";

describe("matchesRoutedRoute route freshness", () => {
  it("returns false when route is null", () => {
    expect(matchesRoutedRoute(null, "dev_1", ["ses_1"])).toBe(false);
  });

  it("returns false when route has no deviceId", () => {
    const route = parseRoute("/");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(false);
  });

  it("returns false when route deviceId does not match", () => {
    const route = parseRoute("/devices/dev_2/projects/proj_1/sessions/ses_1");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(false);
  });

  it("returns true when chat route sessionId matches deleted ID", () => {
    const route = parseRoute("/devices/dev_1/projects/proj_1/sessions/ses_1");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(true);
  });

  it("returns false when chat route sessionId does not match", () => {
    const route = parseRoute("/devices/dev_1/projects/proj_1/sessions/ses_1");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_2"])).toBe(false);
  });

  it("returns true when todos route sessionId matches deleted ID", () => {
    const route = parseRoute(
      "/devices/dev_1/projects/proj_1/sessions/ses_1/todos",
    );
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(true);
  });

  it("returns true when subAgent route subAgentSessionId matches deleted ID", () => {
    const route = parseRoute(
      "/devices/dev_1/projects/proj_1/sessions/ses_1/subagents/sub_ses_1",
    );
    expect(matchesRoutedRoute(route, "dev_1", ["sub_ses_1"])).toBe(true);
  });

  it("returns false when subAgent route subAgentSessionId does not match", () => {
    const route = parseRoute(
      "/devices/dev_1/projects/proj_1/sessions/ses_1/subagents/sub_ses_1",
    );
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(false);
  });

  it("returns false for sessions list route (no sessionId)", () => {
    const route = parseRoute("/devices/dev_1/projects/proj_1/sessions");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(false);
  });

  it("returns false for projects list route (no sessionId)", () => {
    const route = parseRoute("/devices/dev_1/projects");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1"])).toBe(false);
  });

  it("matches any deleted ID in the array", () => {
    const route = parseRoute("/devices/dev_1/projects/proj_1/sessions/ses_2");
    expect(matchesRoutedRoute(route, "dev_1", ["ses_1", "ses_2", "ses_3"])).toBe(
      true,
    );
  });
});
