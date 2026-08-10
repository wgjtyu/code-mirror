import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useInteractionRefs } from "./useInteractionRefs";

let sharedResolvingMap: Map<string, Promise<void>>;

afterEach(() => {
  sharedResolvingMap?.clear();
});

describe("useInteractionRefs", () => {
  it("shares the same resolvingSessionProjectIds Map across separate hook instances", () => {
    const { result: a } = renderHook(() => useInteractionRefs());
    const { result: b } = renderHook(() => useInteractionRefs());

    sharedResolvingMap = a.current.resolvingSessionProjectIdsRef.current;
    expect(a.current.resolvingSessionProjectIdsRef.current).toBe(b.current.resolvingSessionProjectIdsRef.current);
  });

  it("keeps loggedPermissionIdsRef independent across hook instances", () => {
    const { result: a } = renderHook(() => useInteractionRefs());
    const { result: b } = renderHook(() => useInteractionRefs());

    expect(a.current.loggedPermissionIdsRef.current).not.toBe(b.current.loggedPermissionIdsRef.current);
    a.current.loggedPermissionIdsRef.current.add("x");
    expect(a.current.loggedPermissionIdsRef.current.has("x")).toBe(true);
    expect(b.current.loggedPermissionIdsRef.current.has("x")).toBe(false);
  });

  it("keeps notifiedPermissionIdsRef independent across hook instances", () => {
    const { result: a } = renderHook(() => useInteractionRefs());
    const { result: b } = renderHook(() => useInteractionRefs());

    expect(a.current.notifiedPermissionIdsRef.current).not.toBe(b.current.notifiedPermissionIdsRef.current);
    a.current.notifiedPermissionIdsRef.current.add("y");
    expect(b.current.notifiedPermissionIdsRef.current.has("y")).toBe(false);
  });

  it("keeps notifiedQuestionIdsRef independent across hook instances", () => {
    const { result: a } = renderHook(() => useInteractionRefs());
    const { result: b } = renderHook(() => useInteractionRefs());

    expect(a.current.notifiedQuestionIdsRef.current).not.toBe(b.current.notifiedQuestionIdsRef.current);
    a.current.notifiedQuestionIdsRef.current.add("z");
    expect(b.current.notifiedQuestionIdsRef.current.has("z")).toBe(false);
  });
});
