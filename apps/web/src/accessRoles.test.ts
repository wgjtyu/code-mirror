import { describe, expect, it } from "vitest";
import { canOperate, canShare, effectiveAccessRole, isViewOnly } from "./accessRoles";

describe("access role helpers", () => {
  it("uses session role before project and device roles", () => {
    expect(effectiveAccessRole("viewer", "operator", "owner")).toBe("viewer");
    expect(effectiveAccessRole("operator", "viewer", "owner")).toBe("operator");
  });

  it("uses project role before device role", () => {
    expect(effectiveAccessRole(undefined, "viewer", "owner")).toBe("viewer");
    expect(effectiveAccessRole(undefined, "operator", "viewer")).toBe("operator");
  });

  it("falls back to device role", () => {
    expect(effectiveAccessRole(undefined, undefined, "owner")).toBe("owner");
    expect(effectiveAccessRole(undefined, undefined, "viewer")).toBe("viewer");
  });

  it("treats viewer as read-only", () => {
    expect(canOperate("viewer")).toBe(false);
    expect(isViewOnly("viewer")).toBe(true);
  });

  it("allows operator to operate but not share", () => {
    expect(canOperate("operator")).toBe(true);
    expect(canShare("operator")).toBe(false);
  });

  it("allows owner to operate and share", () => {
    expect(canOperate("owner")).toBe(true);
    expect(canShare("owner")).toBe(true);
  });

  it("keeps undefined compatible with legacy unrestricted operation", () => {
    expect(effectiveAccessRole(undefined, undefined, undefined)).toBeUndefined();
    expect(canOperate(undefined)).toBe(true);
    expect(canShare(undefined)).toBe(false);
    expect(isViewOnly(undefined)).toBe(false);
  });
});
