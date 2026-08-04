import { describe, expect, it } from "vitest";
import manifestSource from "../public/manifest.webmanifest?raw";

describe("apps/web/public/manifest.webmanifest", () => {
  it("exposes a stable manifest id for iOS home-screen install identity", () => {
    const manifest = JSON.parse(manifestSource) as Record<string, unknown>;
    expect(manifest.id).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
  });
});
