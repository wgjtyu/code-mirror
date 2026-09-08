import { Box } from "@mantine/core";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useWebStore } from "./store";
import { collectSessionMessages, extractToolDetail, findMessagePart } from "./messagePartLookup";
import { useConsoleContext } from "./ConsoleContext";
import { MessageBlobViewer } from "./MessageBlobViewer";
import { ToolDetailContent } from "./ToolDetailContent";

export function ToolDetailPage() {
  const { deviceId = "", sessionId = "", messageId = "", partId = "" } = useParams();
  const activeDirectory = useConsoleContext().activeDirectory;
  const storeDeviceId = useWebStore((s) => s.selectedDeviceId);
  const selectedSessionId = useWebStore((s) => s.selectedSessionId);
  const currentMessages = useWebStore((s) => s.messages);
  const messagesBySessionKey = useWebStore((s) => s.messagesBySessionKey);
  const sessionProjectPath = useWebStore((s) => s.sessionProjectIndex[sessionId]?.projectPath || "");
  const selectedDeviceId = deviceId || storeDeviceId;

  const messages = collectSessionMessages(messagesBySessionKey, currentMessages, selectedSessionId, selectedDeviceId, sessionId);
  const found = findMessagePart(messages, messageId, partId);
  const detail = found ? extractToolDetail(found.part) : null;

  if (!detail) {
    return (
      <StandalonePage title="Tool details">
        <Box className="empty-state">
          <strong>Tool details not available</strong>
          <span>The referenced tool call could not be loaded. It may have expired or been cleared from memory.</span>
        </Box>
      </StandalonePage>
    );
  }

  const projectPath = sessionProjectPath || activeDirectory;

  return (
    <StandalonePage title={detail.title}>
        <ToolDetailContent key={`${selectedDeviceId}:${sessionId}:${messageId}:${partId}`} input={detail.input} output={detail.output} status={detail.status} tool={detail.tool}>
            <MessageBlobViewer metadata={detail.blobSource} location={{ deviceId: selectedDeviceId, projectPath, sessionId, messageId, partId }} rootLabel="" />
        </ToolDetailContent>
    </StandalonePage>
  );
}
