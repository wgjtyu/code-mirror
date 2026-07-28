import { describe, expect, it } from "vitest";
import { desktopWorkspacePane } from "./ConsoleLayout";

describe("desktopWorkspacePane", () => {
  it("maps canonical workspace routes to the desktop navigator", () => {
    expect(desktopWorkspacePane({ name: "devices" })).toBe("devices");
    expect(desktopWorkspacePane({ name: "projects", deviceId: "dev_1" })).toBe("projects");
    expect(desktopWorkspacePane({ name: "sessions", deviceId: "dev_1", projectId: "proj_1" })).toBe("sessions");
    expect(desktopWorkspacePane({ name: "chat", deviceId: "dev_1", projectId: "proj_1", sessionId: "ses_1" })).toBe("sessions");
  });
});
