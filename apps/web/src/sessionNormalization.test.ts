import { describe, expect, it } from "vitest";
import { normalizeSession } from "./sessionNormalization";

describe("normalizeSession", () => {
  it("keeps the backend and slash commands", () => {
    const session = normalizeSession({
      id: "sess-1",
      backend: "agy",
      commands: [{ name: "compact", description: "Compact the conversation" }],
    });
    expect(session.backend).toBe("agy");
    expect(session.commands).toEqual([{ name: "compact", description: "Compact the conversation" }]);
  });

  it("omits an empty backend", () => {
    const session = normalizeSession({ id: "sess-1" });
    expect(session.backend).toBeUndefined();
  });
});
