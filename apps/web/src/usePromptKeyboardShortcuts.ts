import { MutableRefObject, useEffect } from "react";
import { isValidPiSessionId, logFrontend } from "./api";
import { shouldFocusPromptFromKey } from "./appHelpers";
import { PromptAgent, useWebStore } from "./store";

type UsePromptKeyboardShortcutsOptions = {
  auth: string;
  changePromptAgent: (agent: PromptAgent) => void;
  promptInputRef: MutableRefObject<HTMLTextAreaElement | null>;
  selectedSessionIdRef: MutableRefObject<string>;
  setPromptDraft: (sessionID: string, draft: string) => void;
  setPromptWithoutSession: (updater: (current: string) => string) => void;
};

export function usePromptKeyboardShortcuts({
  auth,
  changePromptAgent,
  promptInputRef,
  selectedSessionIdRef,
  setPromptDraft,
  setPromptWithoutSession,
}: UsePromptKeyboardShortcutsOptions) {
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (isValidPiSessionId(selectedSessionIdRef.current)) return;
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return;
      event.preventDefault();
      const nextAgent: PromptAgent = key === "j" ? "plan" : "build";
      changePromptAgent(nextAgent);
      void logFrontend("info", "prompt agent switched by shortcut", { agent: nextAgent });
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [changePromptAgent, selectedSessionIdRef]);

  useEffect(() => {
    if (auth !== "authenticated") return;
    const handlePromptFocusKey = (event: KeyboardEvent) => {
      if (!shouldFocusPromptFromKey(event)) return;
      const input = promptInputRef.current;
      if (!input) return;
      event.preventDefault();
      input.focus();
      if (selectedSessionIdRef.current) {
        const current = useWebStore.getState().promptDraftBySessionId[selectedSessionIdRef.current] || "";
        setPromptDraft(selectedSessionIdRef.current, `${current}${event.key}`);
      } else {
        setPromptWithoutSession((current) => `${current}${event.key}`);
      }
    };
    window.addEventListener("keydown", handlePromptFocusKey);
    return () => window.removeEventListener("keydown", handlePromptFocusKey);
  }, [auth, promptInputRef, selectedSessionIdRef, setPromptDraft, setPromptWithoutSession]);
}
