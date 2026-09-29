import { useId, useState, type ReactNode } from "react";
import { Badge, Box, Button, Code, Group, Stack, Text } from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import { formatJSON, truncateText } from "./messageUtils";

export function ToolDetailContent({ input, output, status, tool, children, showHeader = true }: {
    input: Record<string, unknown>;
    output: string;
    status: string;
    tool: string;
    children?: ReactNode;
    showHeader?: boolean;
}) {
    const failed = status === "failed" || status === "error";
    return (
        <Stack gap="sm">
            {showHeader && (
                <Group gap="xs">
                    <Badge color="gray" variant="light">{tool}</Badge>
                    <Badge color={failed ? "red" : "green"} variant="light">{status}</Badge>
                </Group>
            )}
            {Object.keys(input).length > 0 && <ToolDetailText label="Input" text={formatJSON(input)} />}
            {output && <ToolDetailText label={failed ? "Error reason" : "Output"} text={output} />}
            {failed && !output && <Text c="red" size="sm">No error reason was provided.</Text>}
            {children}
        </Stack>
    );
}

function ToolDetailText({ label, text }: { label: "Input" | "Output" | "Error reason"; text: string }) {
    const [expanded, setExpanded] = useState(false);
    const contentId = useId();
    const clipboard = useClipboard();
    const isLong = text.length > 12000;
    const contentName = label.toLowerCase();
    const receivedContentName = label === "Error reason" ? contentName : `received ${contentName}`;

    return (
        <Box style={{ minWidth: 0 }}>
            <Group justify="space-between" gap="xs" mb={6}>
                <Text fw={700} size="sm" c={label === "Error reason" ? "red" : undefined}>{label}</Text>
                <Group gap="xs">
                    {isLong && (
                        <Button
                            size="xs"
                            variant="subtle"
                            color="gray"
                            aria-expanded={expanded}
                            aria-controls={contentId}
                            onClick={() => setExpanded(!expanded)}
                        >
                            {expanded ? `Collapse ${contentName}` : `Show full ${receivedContentName}`}
                        </Button>
                    )}
                    {label !== "Input" && (
                        <Button
                            size="xs"
                            variant="subtle"
                            color="gray"
                            onClick={() => {
                                clipboard.reset();
                                clipboard.copy(text);
                            }}
                        >
                            {clipboard.error ? "Copy failed, retry" : clipboard.copied ? "Copied" : `Copy full ${receivedContentName}`}
                        </Button>
                    )}
                </Group>
            </Group>
            {label !== "Input" && clipboard.error && <Text role="alert" size="xs" c="red">Could not copy {contentName}. Please try again.</Text>}
            <Code id={contentId} block>{expanded ? text : truncateText(text, 12000)}</Code>
        </Box>
    );
}
