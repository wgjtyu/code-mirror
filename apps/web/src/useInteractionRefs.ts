import { useRef } from "react";

const resolvingSessionProjectIds = new Map<string, Promise<void>>();

export function useInteractionRefs() {
  return {
    loggedPermissionIdsRef: useRef<Set<string>>(new Set()),
    notifiedPermissionIdsRef: useRef<Set<string>>(new Set()),
    notifiedQuestionIdsRef: useRef<Set<string>>(new Set()),
    resolvingSessionProjectIdsRef: useRef(resolvingSessionProjectIds),
  };
}
