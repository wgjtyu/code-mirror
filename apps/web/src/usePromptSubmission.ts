import { FormEvent, KeyboardEvent, useEffect, useRef } from "react";
import { FilePartInput, Session, logFrontend, opencode, uploadAttachments } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import { isSendShortcutEvent } from "./modelUtils";
import { PromptAgent, SelectedModel, SendShortcut, useWebStore } from "./store";

type UsePromptSubmissionOptions = {
  activeDirectory: string;
  addPendingTaskSession: (sessionID: string, task: { title?: string; projectPath?: string; deviceId?: string }) => void;
  markPendingSessionActivity: (sessionID: string) => void;
  busyAction: BusyAction | null;
  clearPromptDraft: (sessionID: string) => void;
  currentPromptAgent: PromptAgent;
  projectPathInput: string;
  prompt: string;
  promptAttachments: File[];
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
  setPromptAttachments: (attachments: File[]) => void;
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
  busyAction,
  clearPromptDraft,
  currentPromptAgent,
  projectPathInput,
  prompt,
  promptAttachments,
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
  setPromptAttachments,
  setPromptDraft,
  setPromptWithoutSession,
  setSessionStatus,
  refreshActiveProjectSessions,
  currentUserId,
}: UsePromptSubmissionOptions) {
  const currentUserIdRef = useRef(currentUserId);
  const delayedRefreshTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  currentUserIdRef.current = currentUserId;
  useEffect(() => () => {
    for (const timer of delayedRefreshTimersRef.current) clearTimeout(timer);
    delayedRefreshTimersRef.current = [];
  }, [currentUserId]);
  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    await submitPrompt();
  }

  async function submitPrompt() {
    if (!selectedDeviceId || !selectedSessionId || (!prompt.trim() && promptAttachments.length === 0)) return;
    if (selectedSessionViewOnly) return;
    if (busyAction === "sendPrompt") return;
    const requestDeviceId = selectedDeviceId;
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestUserId = currentUserId;
    const identityIsCurrent = () => currentUserIdRef.current === requestUserId
      && useWebStore.getState().selectedDeviceId === requestDeviceId
      && useWebStore.getState().activeProjectPath === requestDirectory;
    setBusyAction("sendPrompt");
    setError("");
    try {
      let fileParts: FilePartInput[] = [];
      if (promptAttachments.length > 0) {
        const upload = await uploadAttachments(requestDeviceId, {
          sessionId: selectedSessionId,
          projectPath: activeDirectory || projectPathInput.trim(),
          files: promptAttachments,
        });
        fileParts = upload.attachments || [];
      }
      const parts: Array<{ type: "text"; text: string } | FilePartInput> = [
        { type: "text", text: prompt.trim() || "Please inspect the attached image." },
        ...fileParts,
      ];
      await opencode(requestDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/prompt_async`,
        projectPath: activeDirectory || projectPathInput.trim(),
        body: { agent: currentPromptAgent, model: selectedPromptModel, parts },
      });
      scrollMessagesToEnd();
      if (refreshActiveProjectSessions && requestDirectory && identityIsCurrent()) {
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
      const pendingTaskTitle = resolveSessionTitle(selectedSessionId);
      const pendingTaskProjectPath = selectedSession?.directory || activeDirectory || projectPathInput.trim();
      addPendingTaskSession(selectedSessionId, {
        title: pendingTaskTitle,
        projectPath: pendingTaskProjectPath,
        deviceId: selectedDeviceId,
      });
      markPendingSessionActivity(selectedSessionId);
      void logFrontend("info", "task session marked pending", { projectPath: pendingTaskProjectPath, sessionID: selectedSessionId, title: pendingTaskTitle });
      setSessionStatus("busy");
      clearPromptDraft(selectedSessionId);
      setPromptAttachments([]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function handlePromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!isSendShortcutEvent(event, sendShortcut)) return;
    event.preventDefault();
    if (selectedSessionViewOnly) return;
    void submitPrompt();
  }

  function handlePromptChange(value: string) {
    if (!selectedSessionId) {
      setPromptWithoutSession(value);
      return;
    }
    setPromptDraft(selectedSessionId, value);
  }

  return { handlePromptChange, handlePromptKeyDown, sendPrompt, submitPrompt };
}
