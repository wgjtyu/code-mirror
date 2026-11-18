import { describe, expect, it } from "vitest";
import { readablePiSidecarError } from "./piErrors";

describe("readablePiSidecarError", () => {
  it("turns a fixed sidecar code into readable text", () => {
    expect(readablePiSidecarError("session_not_found")).toBe("session not found");
    expect(readablePiSidecarError("chat_runtime_unavailable")).toBe("chat runtime unavailable");
  });

  it("keeps free text and malformed values unchanged", () => {
    expect(readablePiSidecarError("pi sidecar returned error status")).toBeNull();
    expect(readablePiSidecarError("Session_not_found")).toBeNull();
    expect(readablePiSidecarError("../etc/passwd")).toBeNull();
    expect(readablePiSidecarError("")).toBeNull();
    expect(readablePiSidecarError(undefined)).toBeNull();
  });
});
