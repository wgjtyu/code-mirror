import { RefObject } from "react";
import { logFrontend, opencode, Session } from "./api";
import { getExactSessionProjectInfo, pendingProjectPath, questionDirectoryQuery } from "./pending";
import { PendingPermission, PendingQuestion, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { accountInteractionCovers } from "./accountInteractionCoverage";

type UsePendingInteractionsOptions = {
  selectedDeviceId: string;
  activeProjectPath: string;
  projectPath: string;
  selectedSessionId: string;
  selectedDeviceIdRef: RefObject<string>;
  currentUserIdRef: RefObject<string>;
  resolvingSessionProjectIdsRef: RefObject<Map<string, Promise<void>>>;
  notifiedQuestionIdsRef: RefObject<Set<string>>;
  setAnsweringQuestionId: (value: string) => void;
  setError: (value: string) => void;
  setSessionAttention: () => void;
  normalizeSession: (value: Record<string, unknown>) => Session;
  normalizePermissionList: (value: unknown, deviceId: string, projectPath: string) => PendingPermission[];
  normalizeQuestionList: (value: unknown, deviceId: string, projectPath: string) => PendingQuestion[];
  logPermissionRequested: (permission: PendingPermission) => void;
  notifyPermissionRequested: (permission: PendingPermission) => void;
  onInboxInteractionDiscovered?: (kind: "permission" | "question", item: PendingPermission | PendingQuestion) => void;
  recordInboxQuestionResponse: (question: PendingQuestion, answers: string[][], rejected?: boolean) => void;
  errorMessage: (error: unknown) => string;
};

export type RefreshPendingPermissionsOptions = {
  deviceId?: string;
  projectPath?: string;
  reason?: string;
  signal?: AbortSignal;
};

export function usePendingInteractions(options: UsePendingInteractionsOptions) {
  const pendingPermissions = useWebStore((state) => state.pendingPermissions);
  const upsertPendingPermission = useWebStore((state) => state.upsertPendingPermission);
  const removePendingPermission = useWebStore((state) => state.removePendingPermission);
  const pendingQuestions = useWebStore((state) => state.pendingQuestions);
  const upsertPendingQuestion = useWebStore((state) => state.upsertPendingQuestion);
  const removePendingQuestion = useWebStore((state) => state.removePendingQuestion);
  const sessionProjectIndex = useWebStore((state) => state.sessionProjectIndex);
  const rememberSessionProjects = useWebStore((state) => state.rememberSessionProjects);

  const devicePendingPermissions = pendingPermissions.filter((permission) => permission.deviceId === options.selectedDeviceId);
  const devicePendingQuestions = pendingQuestions.filter((question) => question.deviceId === options.selectedDeviceId);
  const activeProjectPath = options.activeProjectPath.trim() || options.projectPath.trim();
  const matchesActiveProject = (projectPath: string) => activeProjectPath !== "" && projectPath === activeProjectPath;
  const currentSessionPermissions = activeProjectPath
    ? devicePendingPermissions.filter(
        (permission) => permission.sessionID === options.selectedSessionId && matchesActiveProject(permission.projectPath),
      )
    : [];
  const currentSessionQuestions = activeProjectPath
    ? devicePendingQuestions.filter(
        (question) => question.sessionID === options.selectedSessionId && matchesActiveProject(question.projectPath),
      )
    : [];

  function resolvePendingProjectPath(sessionID: string, explicitProjectPath = "", deviceId?: string) {
    return pendingProjectPath(sessionID, explicitProjectPath, useWebStore.getState().sessionProjectIndex, deviceId || options.selectedDeviceId);
  }

  function hasPendingInteractionForSession(sessionID: string) {
    if (!activeProjectPath) return false;
    const state = useWebStore.getState();
    return state.pendingPermissions.some(
      (permission) =>
        permission.deviceId === options.selectedDeviceId
        && permission.sessionID === sessionID
        && permission.projectPath === activeProjectPath,
    )
      || state.pendingQuestions.some(
        (question) =>
          question.deviceId === options.selectedDeviceId
          && question.sessionID === sessionID
          && question.projectPath === activeProjectPath,
      );
  }

  function resolvePendingSessionProject(
    sessionID: string,
    target: { kind: "permission" | "question"; id: string },
    explicitDeviceId?: string,
    explicitProjectPath?: string,
  ): Promise<void> {
    const deviceId = explicitDeviceId || options.selectedDeviceIdRef.current;
    if (!deviceId || !sessionID) return Promise.resolve();
    const startUserId = options.currentUserIdRef.current;
    const key = [startUserId, deviceId, sessionID, explicitProjectPath || "", target.kind, target.id].map(encodeURIComponent).join(":");
    const existing = options.resolvingSessionProjectIdsRef.current.get(key);
    if (existing) return existing;
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        const session = options.normalizeSession(await opencode<Record<string, unknown>>(deviceId, {
          method: "GET",
          path: `/session/${sessionID}`,
          projectPath: explicitProjectPath,
        }));
        if (options.currentUserIdRef.current !== startUserId) return;
        const state = useWebStore.getState();
        const targetStillPending = target.kind === "permission"
          ? state.pendingPermissions.some((permission) => permission.id === target.id && permission.deviceId === deviceId && permission.sessionID === sessionID)
          : state.pendingQuestions.some((question) => question.id === target.id && question.deviceId === deviceId && question.sessionID === sessionID);
        if (!targetStillPending) return;
        rememberSessionProjects([session], explicitProjectPath, deviceId);
        const backfillTargetProjectPath = session.directory || explicitProjectPath || "";
        if (!backfillTargetProjectPath) return;
        for (const permission of useWebStore.getState().pendingPermissions) {
          if (target.kind === "permission" && permission.id === target.id && permission.deviceId === deviceId && permission.sessionID === sessionID && !permission.projectPath) upsertPendingPermission({ ...permission, projectPath: backfillTargetProjectPath });
        }
        for (const question of useWebStore.getState().pendingQuestions) {
          if (target.kind === "question" && question.id === target.id && question.deviceId === deviceId && question.sessionID === sessionID && !question.projectPath) upsertPendingQuestion({ ...question, projectPath: backfillTargetProjectPath });
        }
      } catch (err) {
        void logFrontend("warn", "pending session project resolve failed", { sessionID, error: options.errorMessage(err) });
      } finally {
        if (options.resolvingSessionProjectIdsRef.current.get(key) === promise) {
          options.resolvingSessionProjectIdsRef.current.delete(key);
        }
      }
    })();
    options.resolvingSessionProjectIdsRef.current.set(key, promise);
    return promise;
  }

  async function refreshPendingQuestions(reason = "manual", refreshOptions: { deviceId?: string; projectPath?: string; signal?: AbortSignal } = {}): Promise<boolean> {
    const deviceId = refreshOptions.deviceId || options.selectedDeviceId;
    if (!deviceId) return false;
    const projectPath = (refreshOptions.projectPath || options.activeProjectPath || options.projectPath).trim();
    if (!projectPath) return false;
    try {
      void logFrontend("info", "pending question refresh started", { deviceID: deviceId, projectPath, reason });
      const data = await opencode<unknown[]>(deviceId, { method: "GET", path: "/question", projectPath }, { signal: refreshOptions.signal });
      if (accountInteractionCovers("opencode", deviceId)) return true;
      const questions = options.normalizeQuestionList(data, deviceId, projectPath).map((question) => ({
        ...question,
        projectPath: resolvePendingProjectPath(question.sessionID, question.projectPath || projectPath),
      }));
      void logFrontend("info", "pending question refresh loaded", {
        count: questions.length,
        deviceID: deviceId,
        projectPath,
        questionIDs: questions.map((question) => question.id),
        reason,
      });
      const currentKeys = new Set(questions.map((question) => interactionCompositeKeyForItem("question", question)));
      for (const question of questions) {
        const key = interactionCompositeKeyForItem("question", question);
        const alreadyPending = useWebStore.getState().pendingQuestions.some((current) => interactionCompositeKeyForItem("question", current) === key);
        upsertPendingQuestion(question);
        if (!alreadyPending) options.onInboxInteractionDiscovered?.("question", question);
      }
      const state = useWebStore.getState();
      for (const question of state.pendingQuestions) {
        if (question.deviceId !== deviceId || currentKeys.has(interactionCompositeKeyForItem("question", question))) continue;
        const questionProjectPath = question.projectPath;
        if (!questionProjectPath || questionProjectPath !== projectPath) continue;
        removePendingQuestion(question.id, question.deviceId, question.projectPath, question.sessionID);
      }
      const titleResolves: Promise<void>[] = [];
      for (const question of questions) {
        if (!question.projectPath || !getExactSessionProjectInfo(useWebStore.getState().sessionProjectIndex[question.sessionID], deviceId, question.projectPath || projectPath)?.title?.trim()) {
          titleResolves.push(resolvePendingSessionProject(question.sessionID, { kind: "question", id: question.id }, deviceId, question.projectPath || projectPath));
        }
      }
      if (titleResolves.length > 0 && !refreshOptions.signal?.aborted) {
        await Promise.all(titleResolves);
      }
      if (questions.some((question) => question.sessionID === options.selectedSessionId)) options.setSessionAttention();
      return true;
    } catch (err) {
      void logFrontend("warn", "pending question refresh failed", { deviceID: deviceId, projectPath, reason, error: options.errorMessage(err) });
      return false;
    }
  }

  async function refreshPendingPermissions(refreshOptions: RefreshPendingPermissionsOptions = {}): Promise<boolean> {
    const deviceId = refreshOptions.deviceId || options.selectedDeviceId;
    if (!deviceId) return false;
    const projectPath = (refreshOptions.projectPath || options.activeProjectPath || options.projectPath).trim();
    if (!projectPath) return false;
    try {
      void logFrontend("info", "pending permission refresh started", {
        deviceID: deviceId,
        projectPath,
        reason: refreshOptions.reason || "manual",
      });
      const data = await opencode<unknown[]>(deviceId, { method: "GET", path: "/permission", projectPath }, { signal: refreshOptions.signal });
      if (accountInteractionCovers("opencode", deviceId)) return true;
      const permissions = options.normalizePermissionList(data, deviceId, projectPath).map((permission) => ({
        ...permission,
        projectPath: resolvePendingProjectPath(permission.sessionID, permission.projectPath || projectPath),
      }));
      void logFrontend("info", "pending permission refresh loaded", {
        count: permissions.length,
        deviceID: deviceId,
        permissionIDs: permissions.map((permission) => permission.id),
        projectPath,
        reason: refreshOptions.reason || "manual",
      });
      const currentKeys = new Set(permissions.map((permission) => interactionCompositeKeyForItem("permission", permission)));
      const titleResolves: Promise<unknown>[] = [];
      for (const permission of permissions) {
        const key = interactionCompositeKeyForItem("permission", permission);
        const alreadyPending = useWebStore.getState().pendingPermissions.some((current) => interactionCompositeKeyForItem("permission", current) === key);
        upsertPendingPermission(permission);
        options.logPermissionRequested(permission);
        if (!permission.projectPath || !getExactSessionProjectInfo(useWebStore.getState().sessionProjectIndex[permission.sessionID], deviceId, permission.projectPath || projectPath)?.title?.trim()) {
          titleResolves.push(resolvePendingSessionProject(permission.sessionID, { kind: "permission", id: permission.id }, deviceId, permission.projectPath || projectPath));
        }
        if (!alreadyPending) options.notifyPermissionRequested(permission);
        if (!alreadyPending) options.onInboxInteractionDiscovered?.("permission", permission);
      }
      if (titleResolves.length > 0 && !refreshOptions.signal?.aborted) {
        await Promise.all(titleResolves);
      }
      for (const permission of useWebStore.getState().pendingPermissions) {
        if (permission.deviceId !== deviceId || currentKeys.has(interactionCompositeKeyForItem("permission", permission))) continue;
        if (!permission.projectPath || permission.projectPath !== projectPath) continue;
        removePendingPermission(permission.id, permission.deviceId, permission.projectPath, permission.sessionID);
      }
      if (permissions.some((permission) => permission.sessionID === options.selectedSessionId)) options.setSessionAttention();
      return true;
    } catch (err) {
      if (refreshOptions.signal?.aborted) return false;
      void logFrontend("warn", "pending permission refresh failed", { deviceID: deviceId, projectPath, reason: refreshOptions.reason || "manual", error: options.errorMessage(err) });
      return false;
    }
  }

  async function respondToQuestion(question: PendingQuestion, answers: string[][]) {
    if (!question.deviceId || !question.sessionID || !question.projectPath) {
      options.setError("This interaction is missing its response target.");
      return;
    }
    options.setAnsweringQuestionId(interactionCompositeKeyForItem("question", question));
    options.setError("");
    try {
      await opencode<boolean>(question.deviceId, {
        method: "POST",
        path: `/question/${question.id}/reply`,
        query: questionDirectoryQuery(question.projectPath, question.sessionID),
        projectPath: question.projectPath,
        body: { answers },
      });
      options.recordInboxQuestionResponse(question, answers);
      removePendingQuestion(question.id, question.deviceId, question.projectPath, question.sessionID);
      options.notifiedQuestionIdsRef.current.delete(interactionCompositeKeyForItem("question", question));
      void logFrontend("info", "question response sent", { questionID: question.id, sessionID: question.sessionID });
    } catch (err) {
      options.setError(options.errorMessage(err));
      void logFrontend("warn", "question response failed", { questionID: question.id, error: options.errorMessage(err) });
    } finally {
      options.setAnsweringQuestionId("");
    }
  }

  async function rejectQuestion(question: PendingQuestion) {
    if (!question.deviceId || !question.sessionID || !question.projectPath) {
      options.setError("This interaction is missing its response target.");
      return;
    }
    options.setAnsweringQuestionId(interactionCompositeKeyForItem("question", question));
    options.setError("");
    try {
      await opencode<boolean>(question.deviceId, {
        method: "POST",
        path: `/question/${question.id}/reject`,
        query: questionDirectoryQuery(question.projectPath, question.sessionID),
        projectPath: question.projectPath,
      });
      options.recordInboxQuestionResponse(question, [], true);
      removePendingQuestion(question.id, question.deviceId, question.projectPath, question.sessionID);
      options.notifiedQuestionIdsRef.current.delete(interactionCompositeKeyForItem("question", question));
      void logFrontend("info", "question rejected", { questionID: question.id, sessionID: question.sessionID });
    } catch (err) {
      options.setError(options.errorMessage(err));
      void logFrontend("warn", "question reject failed", { questionID: question.id, error: options.errorMessage(err) });
    } finally {
      options.setAnsweringQuestionId("");
    }
  }

  return {
    currentSessionPermissions,
    currentSessionQuestions,
    devicePendingPermissions,
    devicePendingQuestions,
    hasPendingInteractionForSession,
    refreshPendingPermissions,
    refreshPendingQuestions,
    rejectQuestion,
    resolvePendingProjectPath,
    resolvePendingSessionProject,
    respondToQuestion,
    sessionProjectIndex,
  };
}
