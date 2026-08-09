import { useRef } from "react";

export function useInteractionRefs() {
  return {
    loggedPermissionIdsRef: useRef<Set<string>>(new Set()),
    notifiedPermissionIdsRef: useRef<Set<string>>(new Set()),
    notifiedQuestionIdsRef: useRef<Set<string>>(new Set()),
    resolvingSessionProjectIdsRef: useRef<Map<string, Promise<void>>>(new Map()),
  };
}
