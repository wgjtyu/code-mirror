import { FormEvent, KeyboardEvent, useEffect, useRef } from "react";
import { FilePartInput, Session, isValidPiSessionId, logFrontend, opencode, promptPiChat, uploadAttachments } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import { isSendShortcutEvent } from "./modelUtils";
import { acceptPiPromptSubmission, beginPiPromptSubmission, endPiPromptSubmission, settlePiPromptSubmission } from "./piPromptTracking";
import { fetchPiChatHistoryDelta } from "./piChatCache";
import { type AttachmentDraftIdentity, PromptAgent, type SelectedModel, type SendShortcut, useWebStore } from "./store";

type AttachmentTarget = AttachmentDraftIdentity & { token: string };

export type UsePromptSubmissionOptions = {
  activeDirectory: string;
  addPendingTaskSession: (sessionID: string, task: { title?: string; projectPath?: string; deviceId?: string }) => void;
  markPendingSessionActivity: (sessionID: string) => void;
  notifyTaskCompleted: (sessionID: string) => void;
  attachmentsReady: boolean;
  blurPromptInput?: () => void;
  busyAction: BusyAction | null;
  clearPromptDraft: (sessionID: string) => void;
  clearPromptAttachments?: (target: AttachmentTarget) => Promise<boolean>;
  currentPromptAgent: PromptAgent;
  isMobileConsole: boolean;
  projectPathInput: string;
  prompt: string;
  promptAttachments: File[];
  promptAttachmentToken: string;
  piModelChangePending?: boolean;
  resolveSessionTitle: (sessionID: string) => string;
  scrollMessagesToEnd: () => void;
  selectedDeviceId: string;
  selectedPromptModel?: SelectedModel;
  selectedSession?: Session;
  selectedSessionId: string;
  selectedSessionViewOnly: boolean;
  sendShortcut: SendShortcut;
  setBusyAction: (action: BusyAction | null) => void;
  setError: (error: string) => void;
  setPromptDraft: (sessionID: string, draft: string) => void;
  setPromptWithoutSession: (draft: string | ((current: string) => string)) => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
  refreshActiveProjectSessions?: (deviceId: string, directory: string) => Promise<void>;
  currentUserId: string;
};

export function usePromptSubmission({
  activeDirectory,
  addPendingTaskSession,
  markPendingSessionActivity,
  notifyTaskCompleted,
  attachmentsReady,
  blurPromptInput,
  busyAction,
  clearPromptDraft,
  clearPromptAttachments,
  currentPromptAgent,
  isMobileConsole,
  projectPathInput,
  prompt,
  promptAttachments,
  promptAttachmentToken,
  piModelChangePending = false,
  resolveSessionTitle,
  scrollMessagesToEnd,
  selectedDeviceId,
  selectedPromptModel,
  selectedSession,
  selectedSessionId,
  selectedSessionViewOnly,
  sendShortcut,
  setBusyAction,
  setError,
  setPromptDraft,
  setPromptWithoutSession,
  setSessionStatus,
  refreshActiveProjectSessions,
  currentUserId,
}: UsePromptSubmissionOptions) {
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const submissionGenerationRef = useRef(0);
  // The busy-action this hook owns. A new prompt submission always sets
  // busyAction to "sendPrompt", but other hooks (createSession, abortSession,
  // refreshDevices, etc.) may overwrite it to a different action while this
  // prompt's request is still in flight. The useEffect below watches the
  // busyAction prop: whenever it changes to something other than
  // "sendPrompt", the ownership claim is dropped so the finally block will
  // not clear a spinner owned by another hook.
  const ownedBusyActionRef = useRef<BusyAction | null>(null);
  const delayedRefreshTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  // When the busyAction prop changes to anything other than "sendPrompt",
  // another hook has taken over the spinner — drop the ownership claim so a
  // late finally block from this hook cannot clear the other hook's busy
  // state. When it changes back to "sendPrompt", ownership stays released
  // because a new submitPrompt call would re-claim it fresh.
  useEffect(() => {
    if (busyAction !== "sendPrompt") {
      ownedBusyActionRef.current = null;
    }
  }, [busyAction]);
  useEffect(() => () => {
    for (const timer of delayedRefreshTimersRef.current) clearTimeout(timer);
    delayedRefreshTimersRef.current = [];
    // A user switch invalidates the owned-busy-action mark so a slow prompt
    // from the previous account cannot clear a spinner the new account
    // owns. The generation guard already prevents the prompt from
    // proceeding, but the ref is a defensive belt against the rare race
    // where the finally fires after the unmount cleanup.
    ownedBusyActionRef.current = null;
  }, [currentUserId]);

  const promptValueRef = useRef(prompt);
  const promptPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const promptRevisionBySessionRef = useRef<Map<string, number>>(new Map());
  const lastPromptBySessionRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    promptValueRef.current = prompt;
  }, [prompt, selectedSessionId]);

  useEffect(() => () => {
    if (promptPersistTimerRef.current) clearTimeout(promptPersistTimerRef.current);
  }, []);

  if (selectedSessionId) {
    const last = lastPromptBySessionRef.current.get(selectedSessionId);
    if (last === undefined) {
      lastPromptBySessionRef.current.set(selectedSessionId, prompt);
      promptRevisionBySessionRef.current.set(selectedSessionId, 0);
    } else if (last !== prompt) {
      lastPromptBySessionRef.current.set(selectedSessionId, prompt);
      const prev = promptRevisionBySessionRef.current.get(selectedSessionId) || 0;
      promptRevisionBySessionRef.current.set(selectedSessionId, prev + 1);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    await submitPrompt();
  }

  async function submitPrompt() {
    const currentPrompt = promptValueRef.current;
    const piSession = isValidPiSessionId(selectedSessionId);
    if (!piSession && !attachmentsReady) return;
    if (!selectedDeviceId || !selectedSessionId) return;
    if (piSession ? !currentPrompt.trim() : !currentPrompt.trim() && promptAttachments.length === 0) return;
    if (selectedSessionViewOnly) return;
    if (piSession && piModelChangePending) return;
    if (piSession) {
      const store = useWebStore.getState();
      if (store.pendingTaskSessions[selectedSessionId] || store.pendingTaskSessionIds.includes(selectedSessionId)) return;
    }
    if (busyAction === "sendPrompt") return;
    // 手机端提交后收起软键盘，避免键盘继续遮挡消息列表。
    if (isMobileConsole) blurPromptInput?.();
    const requestGeneration = ++submissionGenerationRef.current;
    const requestDeviceId = selectedDeviceId;
    const requestSessionId = selectedSessionId;
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestUserId = currentUserId;
    if (promptPersistTimerRef.current) {
      clearTimeout(promptPersistTimerRef.current);
      promptPersistTimerRef.current = null;
    }
    setPromptDraft(requestSessionId, currentPrompt);
    lastPromptBySessionRef.current.set(requestSessionId, currentPrompt);
    const requestRawDraft = currentPrompt;
    const requestRevision = promptRevisionBySessionRef.current.get(requestSessionId) || 0;
    const requestText = currentPrompt.trim();
    const requestFiles = piSession ? [] : promptAttachments.slice();
    const requestAttachmentTarget: AttachmentTarget = {
      ownerUserId: requestUserId,
      deviceId: requestDeviceId,
      sessionId: requestSessionId,
      token: promptAttachmentToken,
    };
    const identityIsCurrent = () => currentUserIdRef.current === requestUserId
      && useWebStore.getState().selectedDeviceId === requestDeviceId
      && useWebStore.getState().selectedSessionId === requestSessionId;
    // Project-refresh guard is intentionally stricter: a delayed project
    // catalog refresh must run only when the user is still viewing exactly
    // the project whose active catalog should be refreshed. When
    // requestDirectory falls back to projectPathInput because activeDirectory
    // is empty, requestDirectory may legitimately differ from the live
    // activeProjectPath; the identity guard above (user/device/session) is
    // what protects busy/clear/error UI from leaking to a switched session,
    // not the directory check.
    const projectRefreshApplicable = () =>
      identityIsCurrent()
      && useWebStore.getState().activeProjectPath === requestDirectory;
    const markTaskPending = () => {
      const title = resolveSessionTitle(requestSessionId);
      const projectPath = selectedSession?.directory || requestDirectory;
      addPendingTaskSession(requestSessionId, { title, projectPath, deviceId: requestDeviceId });
      markPendingSessionActivity(requestSessionId);
      void logFrontend("info", "task session marked pending", { projectPath, sessionID: requestSessionId, title });
    };
    setBusyAction("sendPrompt");
    ownedBusyActionRef.current = "sendPrompt";
    setError("");
    try {
      if (isValidPiSessionId(requestSessionId)) {
        const submissionToken = beginPiPromptSubmission(requestUserId, requestDeviceId, requestSessionId);
        const runtimeProjectPath = selectedSession?.directory || requestDirectory;
        try {
          markTaskPending();
          // A newly established Cloud observer emits the session's pre-prompt
          // idle baseline before chat.prompt reaches Pi. Publish the local busy
          // intent first so that baseline cannot flash Idle over a submitted run.
          if (identityIsCurrent()) setSessionStatus("busy");
          useWebStore.getState().setPiSessionRuntimeStatus(requestDeviceId, runtimeProjectPath, requestSessionId, "busy");
          await promptPiChat(requestDeviceId, requestSessionId, requestText);
        } catch (error) {
          endPiPromptSubmission(requestUserId, requestDeviceId, requestSessionId, submissionToken);
          if (currentUserIdRef.current === requestUserId) {
            const store = useWebStore.getState();
            store.removePendingTaskSession(requestSessionId);
            store.setPiSessionRuntimeStatus(requestDeviceId, runtimeProjectPath, requestSessionId, "idle");
            if (identityIsCurrent()) setSessionStatus("idle");
          }
          throw error;
        }
        acceptPiPromptSubmission(requestUserId, requestDeviceId, requestSessionId, submissionToken);
        if (currentUserIdRef.current !== requestUserId) {
          endPiPromptSubmission(requestUserId, requestDeviceId, requestSessionId, submissionToken);
          return;
        }
        void fetchPiChatHistoryDelta(requestUserId, requestDeviceId, requestSessionId).then((loaded) => {
          const history = loaded?.history;
          if (!history) return;
          if (settlePiPromptSubmission(requestUserId, requestDeviceId, requestSessionId, submissionToken, history.cursor)
            && currentUserIdRef.current === requestUserId
            && history.status === "idle") notifyTaskCompleted(requestSessionId);
        }).catch((error) => {
          void logFrontend("warn", "Pi prompt completion reconciliation failed", { message: errorMessage(error), sessionID: requestSessionId });
        });
        clearPromptDraft(requestSessionId);
        if (identityIsCurrent()) {
          scrollMessagesToEnd();
          setSessionStatus("busy");
        }
        return;
      }
      let fileParts: FilePartInput[] = [];
      if (requestFiles.length > 0) {
        const upload = await uploadAttachments(requestDeviceId, {
          sessionId: requestSessionId,
          projectPath: requestDirectory,
          files: requestFiles,
        });
        fileParts = upload.attachments || [];
      }
      if (currentUserIdRef.current !== requestUserId) {
        return;
      }
      const parts: Array<{ type: "text"; text: string } | FilePartInput> = [
        { type: "text", text: requestText || "Please inspect the attached image." },
        ...fileParts,
      ];
      await opencode(requestDeviceId, {
        method: "POST",
        path: `/session/${requestSessionId}/prompt_async`,
        projectPath: requestDirectory,
        body: { agent: currentPromptAgent, model: selectedPromptModel, parts },
      });
      if (currentUserIdRef.current !== requestUserId) {
        return;
      }
      if (refreshActiveProjectSessions && requestDirectory && projectRefreshApplicable()) {
        void refreshActiveProjectSessions(requestDeviceId, requestDirectory).catch((err) => {
          void logFrontend("warn", "prompt active project catalog refresh failed", { deviceId: requestDeviceId, directory: requestDirectory, message: errorMessage(err) });
        });
        const timer = window.setTimeout(() => {
          delayedRefreshTimersRef.current = delayedRefreshTimersRef.current.filter((item) => item !== timer);
          const current = useWebStore.getState();
          if (currentUserIdRef.current === requestUserId && current.selectedDeviceId === requestDeviceId && current.activeProjectPath === requestDirectory) {
            void refreshActiveProjectSessions(requestDeviceId, requestDirectory).catch((err) => {
              void logFrontend("warn", "prompt delayed catalog refresh failed", { deviceId: requestDeviceId, directory: requestDirectory, message: errorMessage(err) });
            });
          }
        }, 500);
        delayedRefreshTimersRef.current.push(timer);
      }
      markTaskPending();
      const isStillSelectedForSessionA =
        useWebStore.getState().selectedDeviceId === requestDeviceId
        && useWebStore.getState().selectedSessionId === requestSessionId;
      // Clear A's text draft using the per-session revision + raw-value guard so
      // it works regardless of whether the user is still on A or has already
      // navigated to B. This is the "A finishes and clears only A" path.
      const currentRevision = promptRevisionBySessionRef.current.get(requestSessionId) || 0;
      const currentDraftForSession = useWebStore.getState().promptDraftBySessionId[requestSessionId];
      if (
        currentRevision === requestRevision
        && (currentDraftForSession || "") === requestRawDraft
      ) {
        clearPromptDraft(requestSessionId);
      }
      // UI-facing scroll + session-status updates are guarded to current A only:
      // switching to B while A is in flight must not scroll B or mark B busy.
      if (isStillSelectedForSessionA) {
        scrollMessagesToEnd();
        setSessionStatus("busy");
      }
      if (clearPromptAttachments && requestFiles.length > 0 && requestAttachmentTarget.token) {
        const cleared = await clearPromptAttachments(requestAttachmentTarget);
        if (!cleared) {
          if (identityIsCurrent()) {
            setError("Could not clear saved attachments after send");
          } else {
            void logFrontend("warn", "stale attachment cleanup failed after identity change", {
              deviceId: requestDeviceId,
              sessionId: requestSessionId,
            });
          }
        }
      }
    } catch (err) {
      if (identityIsCurrent()) {
        setError(errorMessage(err));
      } else {
        void logFrontend("warn", "prompt submission failed after identity change", {
          error: errorMessage(err),
        });
      }
    } finally {
      // Busy-clear guard: only clear when (a) no newer prompt submission has
      // started, AND (b) this hook still owns the spinner. Ownership is
      // dropped whenever the busyAction prop changes to a non-"sendPrompt"
      // value (another hook took over) or on user/account switch, so a
      // stale prompt completion cannot wipe out another action's spinner.
      if (
        submissionGenerationRef.current === requestGeneration &&
        ownedBusyActionRef.current === "sendPrompt"
      ) {
        ownedBusyActionRef.current = null;
        setBusyAction(null);
      }
    }
  }

  function handlePromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Mobile keyboards submit with a plain Enter (enterKeyHint="send") and
    // have no configured modifier keys, so mobile always uses Enter to send.
    const shortcut = isMobileConsole ? "enter" : sendShortcut;
    if (!isSendShortcutEvent(event, shortcut)) return;
    event.preventDefault();
    if (selectedSessionViewOnly) return;
    if (!isValidPiSessionId(selectedSessionId) && !attachmentsReady) return;
    void submitPrompt();
  }

  function handlePromptChange(value: string) {
    promptValueRef.current = value;
    const sessionID = selectedSessionId;
    if (promptPersistTimerRef.current) clearTimeout(promptPersistTimerRef.current);
    promptPersistTimerRef.current = setTimeout(() => {
      promptPersistTimerRef.current = null;
      if (!sessionID) {
        setPromptWithoutSession(value);
        return;
      }
      setPromptDraft(sessionID, value);
    }, 250);
  }

  return { handlePromptChange, handlePromptKeyDown, sendPrompt, submitPrompt };
}
