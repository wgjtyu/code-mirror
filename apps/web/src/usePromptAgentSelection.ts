import { useCallback } from "react";
import { PromptAgent } from "./store";

type UsePromptAgentSelectionOptions = {
  promptAgent: PromptAgent;
  promptAgentBySessionId: Record<string, PromptAgent>;
  selectedSessionId: string;
  setPromptAgent: (agent: PromptAgent) => void;
  setSessionPromptAgent: (sessionId: string, agent: PromptAgent) => void;
};

export function usePromptAgentSelection({ promptAgent, promptAgentBySessionId, selectedSessionId, setPromptAgent, setSessionPromptAgent }: UsePromptAgentSelectionOptions) {
  const currentPromptAgent = selectedSessionId ? promptAgentBySessionId[selectedSessionId] || promptAgent : promptAgent;
  const changePromptAgent = useCallback((agent: PromptAgent) => {
    if (selectedSessionId) {
      setSessionPromptAgent(selectedSessionId, agent);
      return;
    }
    setPromptAgent(agent);
  }, [selectedSessionId, setPromptAgent, setSessionPromptAgent]);

  return { changePromptAgent, currentPromptAgent };
}
