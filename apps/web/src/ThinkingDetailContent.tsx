import { Box } from "@mantine/core";
import { MarkdownRenderer } from "./markdownRenderer";

export function ThinkingDetailContent({ text }: { text: string }) {
    return (
        <Box className="markdown-content reasoning-text thinking-detail-content">
            <MarkdownRenderer text={text} />
        </Box>
    );
}
