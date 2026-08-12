import { useCallback, useEffect, useRef, useState } from "react";
import {
  type IndexedDbPurgeSignal,
  highResNow,
  subscribeToIndexedDbPurgeSignals,
} from "./indexedDbStorage";
import {
  type ExactDeleteStatus,
  createAttachmentDraftToken,
  deletePromptAttachmentDraftExact,
  flushPromptAttachmentDraftWrites,
  readPromptAttachmentDraft,
  validateAttachmentFiles,
  writePromptAttachmentDraft,
} from "./promptAttachmentDraftDb";

export type AttachmentDraftPersistenceStatus =
  | "idle"
  | "hydrating"
  | "ready"
  | "saving"
  | "error";

type UsePromptAttachmentDraftOptions = {
  currentUserId: string;
  deviceId: string;
  sessionId: string;
  projectPath: string;
  authReady: boolean;
  resourcesReady: boolean;
  onPersistenceError?: (message: string) => void;
};

type DraftState = {
  key: string;
  ownerUserId: string;
  deviceId: string;
  sessionId: string;
  files: File[];
  token: string;
  ready: boolean;
  status: AttachmentDraftPersistenceStatus;
  generation: number;
  updatedAt: number;
};

const EMPTY_DRAFT_STATE: DraftState = {
  key: "",
  ownerUserId: "",
  deviceId: "",
  sessionId: "",
  files: [],
  token: "",
  ready: false,
  status: "idle",
  generation: 0,
  updatedAt: 0,
};

function identityKey(
  ownerUserId: string,
  deviceId: string,
  sessionId: string,
): string {
  return ownerUserId && deviceId && sessionId
    ? `${ownerUserId}:${deviceId}:${sessionId}`
    : "";
}

export function usePromptAttachmentDraft({
  currentUserId,
  deviceId,
  sessionId,
  projectPath,
  authReady,
  resourcesReady,
  onPersistenceError,
}: UsePromptAttachmentDraftOptions) {
  const expectedKey = identityKey(currentUserId, deviceId, sessionId);

  const [state, setState] = useState<DraftState>(() => ({
    ...EMPTY_DRAFT_STATE,
    key: expectedKey,
    ready: !expectedKey,
    status: expectedKey ? "hydrating" : "idle",
  }));

  const stateRef = useRef(state);
  stateRef.current = state;

  // Maintain expected identity ref for purge handling
  const expectedIdentityRef = useRef({
    key: expectedKey,
    ownerUserId: currentUserId,
    deviceId,
    sessionId,
  });
  expectedIdentityRef.current = {
    key: expectedKey,
    ownerUserId: currentUserId,
    deviceId,
    sessionId,
  };

  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;
  const onErrorRef = useRef(onPersistenceError);
  onErrorRef.current = onPersistenceError;

  const handlePurge = useCallback(
    (signal: IndexedDbPurgeSignal) => {
      const expected = expectedIdentityRef.current;
      // Owner-scoped purge signals must only apply to the same owner. A
      // foreign-owner purge (same device/project/session) MUST NOT clear this
      // hook's state — only the global/attachment-cache-clear/full-scope (no owner) or
      // matching-owner purge clears it.
      const signalOwner = (signal as { ownerUserId?: string }).ownerUserId;
      const ownerMatchesOrUnscoped =
        signalOwner === undefined ||
        signalOwner === "" ||
        signalOwner === expected.ownerUserId;
      const isMatchingScope =
        (signal.scope === "global" || signal.scope === "attachment-cache-clear") ||
        (signal.scope === "device" &&
          signal.deviceId === expected.deviceId &&
          ownerMatchesOrUnscoped) ||
        (signal.scope === "session" &&
          signal.deviceId === expected.deviceId &&
          signal.sessionId === expected.sessionId &&
          ownerMatchesOrUnscoped) ||
        (signal.scope === "project" &&
          signal.deviceId === expected.deviceId &&
          signal.projectPath === projectPathRef.current &&
          ownerMatchesOrUnscoped);
      if (isMatchingScope) {
        setState((prev) => {
          if (!expected.key) {
            return { ...EMPTY_DRAFT_STATE, ready: true, status: "idle", generation: prev.generation + 1, updatedAt: 0 };
          }
          if (signal.purgeAt !== undefined && prev.updatedAt > signal.purgeAt) {
            return prev;
          }
          return {
            key: expected.key,
            ownerUserId: expected.ownerUserId,
            deviceId: expected.deviceId,
            sessionId: expected.sessionId,
            files: [],
            token: "",
            ready: true,
            status: "ready",
            generation: prev.generation + 1,
            updatedAt: 0,
          };
        });
        return;
      }
      if (
        signal.scope === "attachment-exact-delete" &&
        signal.deviceId === expected.deviceId &&
        signal.sessionId === expected.sessionId &&
        signal.ownerUserId === expected.ownerUserId &&
        signal.token
      ) {
        setState((prev) => {
          if (prev.token !== signal.token) return prev;
          return {
            key: prev.key,
            ownerUserId: prev.ownerUserId,
            deviceId: prev.deviceId,
            sessionId: prev.sessionId,
            files: [],
            token: "",
            ready: true,
            status: "ready",
            generation: prev.generation,
            updatedAt: 0,
          };
        });
        return;
      }
    },
    [],
  );

  useEffect(() => {
    return subscribeToIndexedDbPurgeSignals(handlePurge);
  }, [handlePurge]);

  useEffect(() => {
    if (!authReady || !resourcesReady) {
      setState((prev) => {
        if (prev.key === "" && prev.status === "idle") return prev;
        return { ...EMPTY_DRAFT_STATE, generation: prev.generation + 1 };
      });
      return;
    }
    if (!expectedKey) {
      setState((prev) => {
        if (prev.key === "" && prev.status === "idle" && prev.ready) return prev;
        return { ...EMPTY_DRAFT_STATE, ready: true, status: "idle", generation: prev.generation + 1 };
      });
      return;
    }

    const generation = (stateRef.current.generation || 0) + 1;
    setState({
      key: expectedKey,
      ownerUserId: currentUserId,
      deviceId,
      sessionId,
      files: [],
      token: "",
      ready: false,
      status: "hydrating",
      generation,
      updatedAt: 0,
    });

    let canceled = false;
    readPromptAttachmentDraft(deviceId, sessionId, currentUserId, projectPath)
      .then((result) => {
        if (canceled) return;
        const current = stateRef.current;
        if (current.generation !== generation) return;
        if (current.key !== expectedKey) return;
        setState({
          key: expectedKey,
          ownerUserId: currentUserId,
          deviceId,
          sessionId,
          files: result ? result.files : [],
          token: result ? result.token : "",
          ready: true,
          status: "ready",
          generation,
          updatedAt: result ? result.updatedAt : 0,
        });
      })
      .catch(() => {
        if (canceled) return;
        const current = stateRef.current;
        if (current.generation !== generation) return;
        if (current.key !== expectedKey) return;
        setState({
          key: expectedKey,
          ownerUserId: currentUserId,
          deviceId,
          sessionId,
          files: [],
          token: "",
          ready: true,
          status: "error",
          generation,
          updatedAt: 0,
        });
        onErrorRef.current?.("Could not load saved attachments");
      });

    return () => {
      canceled = true;
    };
  }, [expectedKey, authReady, resourcesReady, currentUserId, deviceId, sessionId]);

  const setFiles = useCallback(
    (nextFiles: File[]): { applied: File[]; rejected: { file: File; reason: string }[] } => {
      const current = stateRef.current;
      const expected = expectedIdentityRef.current;

      // Validate against both current state and expected identity
      if (!current.key || !current.ready || current.key !== expected.key) {
        return {
          applied: [],
          rejected: nextFiles.map((file) => ({ file, reason: "Attachments not ready" })),
        };
      }

      const { valid, rejected } = validateAttachmentFiles(nextFiles);
      const token = valid.length > 0 ? createAttachmentDraftToken() : "";
      const now = highResNow();
      setState({
        key: current.key,
        ownerUserId: current.ownerUserId,
        deviceId: current.deviceId,
        sessionId: current.sessionId,
        files: valid,
        token,
        ready: true,
        status: "saving",
        generation: current.generation,
        updatedAt: now,
      });

      const captured = {
        key: current.key,
        generation: current.generation,
        ownerUserId: current.ownerUserId,
        deviceId: current.deviceId,
        sessionId: current.sessionId,
        token,
      };

      // Check if identity has changed before starting the write
      if (stateRef.current.generation !== captured.generation) {
        return { applied: valid, rejected };
      }

      writePromptAttachmentDraft(
        captured.deviceId,
        captured.sessionId,
        captured.ownerUserId,
        valid,
        projectPathRef.current,
        token,
      )
        .then((ok) => {
          setState((prev) => {
            if (prev.generation !== captured.generation || prev.token !== captured.token) return prev;
            if (ok) {
              return { ...prev, status: "ready" };
            }
            return { ...prev, status: "error" };
          });
          if (!ok) {
            onErrorRef.current?.("Failed to save attachments");
          }
        })
        .catch(() => {
          setState((prev) => {
            if (prev.generation !== captured.generation || prev.token !== captured.token) return prev;
            return { ...prev, status: "error" };
          });
          onErrorRef.current?.("Failed to save attachments");
        });

      return { applied: valid, rejected };
    },
    [],
  );

  const clearAfterSend = useCallback(
    async (target: { ownerUserId: string; deviceId: string; sessionId: string; token: string }): Promise<boolean> => {
      const current = stateRef.current;
      const targetKey = identityKey(target.ownerUserId, target.deviceId, target.sessionId);
      const isTargetCurrent = current.key === targetKey && current.token === target.token;
      // Do NOT clear local state before knowing the delete result. If the
      // exact delete resolves `superseded`, a newer durable token exists and
      // hiding the current in-memory revision (which may already reflect
      // that newer token) would lose user work. Inspect the status first
      // and only mutate state when it is safe.
      let status: ExactDeleteStatus;
      try {
        status = await deletePromptAttachmentDraftExact(target, target.token);
      } catch (err) {
        const stillCurrent = stateRef.current.key === targetKey && stateRef.current.token === target.token;
        if (stillCurrent) {
          onErrorRef.current?.(
            `Could not clear saved attachments after send: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        return false;
      }
      if (status === "superseded") {
        const after = stateRef.current;
        if (after.key === targetKey && after.token === target.token) {
          if (after.key !== targetKey) return true;
          try {
            const fresh = await readPromptAttachmentDraft(
              target.deviceId,
              target.sessionId,
              target.ownerUserId,
              projectPathRef.current,
            );
            if (stateRef.current.key !== targetKey) return true;
            setState((prev) => {
              if (prev.key !== targetKey) return prev;
              return {
                key: targetKey,
                ownerUserId: target.ownerUserId,
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                files: fresh ? fresh.files : [],
                token: fresh ? fresh.token : "",
                ready: true,
                status: "ready",
                generation: prev.generation + 1,
                updatedAt: fresh ? fresh.updatedAt : 0,
              };
            });
          } catch (rereadErr) {
            if (stateRef.current.key !== targetKey) return true;
            setState((prev) => {
              if (prev.key !== targetKey) return prev;
              return {
                ...prev,
                status: "error",
              };
            });
            onErrorRef.current?.(
              `Could not re-read saved attachments after superseded clear: ${
                rereadErr instanceof Error ? rereadErr.message : String(rereadErr)
              }`,
            );
            return false;
          }
        }
        return true;
      }
      // status === "deleted" || status === "absent": the OLD source is
      // captured-source-gone, clearing the OLD submission is successful.
      // Clear local state only when the local hook still reflects the
      // OLD submitted token (matches the captured source we just
      // successfully deleted). A newer local revision is preserved.
      const after = stateRef.current;
      const stillCurrent = after.key === targetKey && after.token === target.token;
      if (stillCurrent) {
        setState((prev) => {
          if (prev.token !== target.token) return prev;
          return {
            key: prev.key,
            ownerUserId: prev.ownerUserId,
            deviceId: prev.deviceId,
            sessionId: prev.sessionId,
            files: [],
            token: "",
            ready: true,
            status: "ready",
            generation: prev.generation,
            updatedAt: 0,
          };
        });
      }
      return true;
    },
    [],
  );

  const flush = useCallback(() => flushPromptAttachmentDraftWrites(), []);

  // Return masked snapshot if state identity doesn't match expected identity
  // This prevents one-render A->B/account leakage before the effect runs
  const isIdentityMismatch = state.key !== expectedKey;

  return {
    files: isIdentityMismatch ? [] : state.files,
    ready: isIdentityMismatch ? false : state.ready,
    status: isIdentityMismatch ? ("hydrating" as const) : state.status,
    token: isIdentityMismatch ? "" : state.token,
    setFiles,
    clearAfterSend,
    flush,
  };
}
