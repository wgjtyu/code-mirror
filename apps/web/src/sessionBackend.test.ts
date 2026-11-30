import { describe, expect, it } from "vitest";
import {
  normalizeSessionBackend,
  sessionBackendColor,
  sessionBackendLabel,
} from "./sessionBackend";

describe("sessionBackend", () => {
  it("defaults missing backends to pi", () => {
    expect(normalizeSessionBackend(undefined)).toBe("pi");
    expect(sessionBackendLabel(undefined)).toBe("Pi");
    expect(sessionBackendColor(undefined)).toBe("blue");
  });

  it("labels Antigravity sessions", () => {
    expect(sessionBackendLabel("agy")).toBe("Antigravity");
    expect(sessionBackendColor("agy")).toBe("teal");
  });

  it("labels Codex sessions", () => {
    expect(sessionBackendLabel("codex")).toBe("Codex");
    expect(sessionBackendColor("codex")).toBe("violet");
  });

  it("keeps unknown backend ids visible", () => {
    expect(normalizeSessionBackend("future")).toBe("future");
    expect(sessionBackendLabel("future")).toBe("future");
    expect(sessionBackendColor("future")).toBe("gray");
  });
});
