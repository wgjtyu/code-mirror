import { create } from "zustand";
import { persist } from "zustand/middleware";
import { MessageBundle, Session } from "./api";

export type PromptAgent = "plan" | "build";

type Updater<T> = T | ((current: T) => T);

type WebState = {
  selectedDeviceId: string;
  projectPath: string;
  activeProjectPath: string;
  sessions: Session[];
  selectedSessionId: string;
  messages: MessageBundle[];
  promptAgent: PromptAgent;
  pendingTaskSessionIds: string[];
  setSelectedDeviceId: (value: string) => void;
  setProjectPath: (value: string) => void;
  setActiveProjectPath: (value: string) => void;
  setSessions: (value: Updater<Session[]>) => void;
  setSelectedSessionId: (value: string) => void;
  setMessages: (value: Updater<MessageBundle[]>) => void;
  setPromptAgent: (value: PromptAgent) => void;
  addPendingTaskSession: (sessionID: string) => void;
  removePendingTaskSession: (sessionID: string) => void;
};

const MESSAGE_CACHE_LIMIT = 50;

export const useWebStore = create<WebState>()(
  persist(
    (set) => ({
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      sessions: [],
      selectedSessionId: "",
      messages: [],
      promptAgent: "build",
      pendingTaskSessionIds: [],
      setSelectedDeviceId: (selectedDeviceId) => set({ selectedDeviceId }),
      setProjectPath: (projectPath) => set({ projectPath }),
      setActiveProjectPath: (activeProjectPath) => set({ activeProjectPath }),
      setSessions: (value) => set((state) => ({ sessions: applyUpdater(value, state.sessions) })),
      setSelectedSessionId: (selectedSessionId) => set({ selectedSessionId }),
      setMessages: (value) => set((state) => ({ messages: applyUpdater(value, state.messages).slice(-MESSAGE_CACHE_LIMIT) })),
      setPromptAgent: (promptAgent) => set({ promptAgent }),
      addPendingTaskSession: (sessionID) => set((state) => (
        state.pendingTaskSessionIds.includes(sessionID)
          ? {}
          : { pendingTaskSessionIds: [...state.pendingTaskSessionIds, sessionID] }
      )),
      removePendingTaskSession: (sessionID) => set((state) => ({
        pendingTaskSessionIds: state.pendingTaskSessionIds.filter((id) => id !== sessionID),
      })),
    }),
    {
      name: "code-mirror-web-state-v1",
      partialize: (state) => ({
        selectedDeviceId: state.selectedDeviceId,
        projectPath: state.projectPath,
        activeProjectPath: state.activeProjectPath,
        sessions: state.sessions,
        selectedSessionId: state.selectedSessionId,
        messages: state.messages.slice(-MESSAGE_CACHE_LIMIT),
        promptAgent: state.promptAgent,
        pendingTaskSessionIds: state.pendingTaskSessionIds,
      }),
    },
  ),
);

function applyUpdater<T>(value: Updater<T>, current: T) {
  return typeof value === "function" ? (value as (current: T) => T)(current) : value;
}
