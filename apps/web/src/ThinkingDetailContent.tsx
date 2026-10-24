import { Box } from "@mantine/core";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function ThinkingDetailContent({ text }: { text: string }) {
    return (
        <Box className="markdown-content reasoning-text thinking-detail-content">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
        </Box>
    );
}
