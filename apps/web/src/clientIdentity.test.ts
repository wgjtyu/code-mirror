import { afterEach, describe, expect, it, vi } from "vitest";
import { clientID } from "./clientIdentity";

describe("clientID", () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("returns a stable id for the same browser profile", () => {
    const first = clientID();
    const second = clientID();
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(0);
  });

  it("persists the id in local storage", () => {
    const id = clientID();
    expect(window.localStorage.getItem("code-mirror:client-id")).toBe(id);
  });

  it("reuses a stored id that matches the server charset", () => {
    window.localStorage.setItem("code-mirror:client-id", "client-1_A");
    expect(clientID()).toBe("client-1_A");
  });

  it("replaces a stored id with unsafe characters", () => {
    window.localStorage.setItem("code-mirror:client-id", "client 1/../x");
    const id = clientID();
    expect(id).not.toBe("client 1/../x");
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  });

  it("falls back to a session id when local storage is unavailable", () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const first = clientID();
    expect(first).not.toBe("");
    expect(first).toBe(clientID());
    getItem.mockRestore();
    setItem.mockRestore();
  });
});
