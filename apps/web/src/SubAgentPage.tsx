import { Box } from "@mantine/core";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useConsoleContext } from "./ConsoleContext";
import { useSubAgentMessages } from "./useSubAgentMessages";
import { messageGroupSegments } from "./messageRendering";
import { SubAgentMessageView } from "./SubAgentMessageView";
import { useWebStore } from "./store";

export function SubAgentPage() {
  const { sessionId: parentSessionId = "", subAgentSessionId = "" } = useParams();
  const { registerSubAgentMessageListener, selectedDeviceId, selectedProjectId, activeDirectory } = useConsoleContext();
  const sessions = useWebStore((s) => s.sessions);

  const { messages, loading, error } = useSubAgentMessages({
    active: true,
    deviceId: selectedDeviceId,
    projectPath: activeDirectory,
    sessionId: subAgentSessionId,
    registerSubAgentMessageListener,
  });

  const parentSession = sessions.find((s) => s.id === parentSessionId);
  const title = parentSession?.title ? `Sub-agent · ${parentSession.title}` : "Sub-agent messages";

  return (
    <StandalonePage title={title}>
      <Box className="sub-agent-page-panel">
        <SubAgentMessageView
          error={error}
          loading={loading}
          messages={messages}
          renderBlocks={(messages) => messageGroupSegments(messages, selectedDeviceId, selectedProjectId, activeDirectory, true, registerSubAgentMessageListener, subAgentSessionId)}
          sessionId={subAgentSessionId}
        />
      </Box>
    </StandalonePage>
  );
}