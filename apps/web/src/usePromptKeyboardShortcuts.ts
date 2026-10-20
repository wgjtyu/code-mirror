import { MutableRefObject, useEffect } from "react";
import { isValidPiSessionId, logFrontend } from "./api";
import { shouldFocusPromptFromKey } from "./appHelpers";
import { useWebStore } from "./store";

type UsePromptKeyboardShortcutsOptions = {
  auth: string;
  promptInputRef: MutableRefObject<HTMLTextAreaElement | null>;
  selectedSessionIdRef: MutableRefObject<string>;
  setPromptDraft: (sessionID: string, draft: string) => void;
  setPromptWithoutSession: (updater: (current: string) => string) => void;
};

export function usePromptKeyboardShortcuts({
  auth,
  promptInputRef,
  selectedSessionIdRef,
  setPromptDraft,
  setPromptWithoutSession,
}: UsePromptKeyboardShortcutsOptions) {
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
