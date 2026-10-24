import { Box } from "@mantine/core";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useWebStore } from "./store";
import { collectSessionMessages, extractThinkingDetail, findMessagePart } from "./messagePartLookup";
import { ThinkingDetailContent } from "./ThinkingDetailContent";

export function ThinkingDetailPage() {
    const { deviceId = "", sessionId = "", messageId = "", partId = "" } = useParams();
    const storeDeviceId = useWebStore((s) => s.selectedDeviceId);
    const selectedSessionId = useWebStore((s) => s.selectedSessionId);
    const currentMessages = useWebStore((s) => s.messages);
    const messagesBySessionKey = useWebStore((s) => s.messagesBySessionKey);
    const selectedDeviceId = deviceId || storeDeviceId;

    const messages = collectSessionMessages(messagesBySessionKey, currentMessages, selectedSessionId, selectedDeviceId, sessionId);
    const found = findMessagePart(messages, messageId, partId);
    const detail = found ? extractThinkingDetail(found.part) : null;

    if (!detail) {
        return (
            <StandalonePage title="Thinking">
                <Box className="empty-state">
                    <strong>Thinking not available</strong>
                    <span>The referenced thinking content could not be loaded. It may have expired or been cleared from memory.</span>
                </Box>
            </StandalonePage>
        );
    }

    return (
        <StandalonePage title="Thinking">
            <ThinkingDetailContent text={detail.text} />
        </StandalonePage>
    );
}
