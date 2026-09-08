import { useId, useState, type ReactNode } from "react";
import { Badge, Box, Button, Code, Group, Stack, Text } from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import { formatJSON, truncateText } from "./messageUtils";

export function ToolDetailContent({ input, output, status, tool, children }: {
    input: Record<string, unknown>;
    output: string;
    status: string;
    tool: string;
    children?: ReactNode;
}) {
    return (
        <Stack gap="sm">
            <Group gap="xs">
                <Badge color="gray" variant="light">{tool}</Badge>
                <Badge color={status === "failed" || status === "error" ? "red" : "green"} variant="light">{status}</Badge>
            </Group>
            {Object.keys(input).length > 0 && <ToolDetailText label="Input" text={formatJSON(input)} />}
            {output && <ToolDetailText label="Output" text={output} />}
            {children}
        </Stack>
    );
}

function ToolDetailText({ label, text }: { label: "Input" | "Output"; text: string }) {
    const [expanded, setExpanded] = useState(false);
    const contentId = useId();
    const clipboard = useClipboard();
    const isLong = text.length > 12000;

    return (
        <Box style={{ minWidth: 0 }}>
            <Group justify="space-between" gap="xs" mb={6}>
                <Text fw={700} size="sm">{label}</Text>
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
                            {expanded ? `Collapse ${label.toLowerCase()}` : `Show full received ${label.toLowerCase()}`}
                        </Button>
                    )}
                    {label === "Output" && (
                        <Button
                            size="xs"
                            variant="subtle"
                            color="gray"
                            onClick={() => {
                                clipboard.reset();
                                clipboard.copy(text);
                            }}
                        >
                            {clipboard.error ? "Copy failed, retry" : clipboard.copied ? "Copied" : "Copy full received output"}
                        </Button>
                    )}
                </Group>
            </Group>
            {label === "Output" && clipboard.error && <Text role="alert" size="xs" c="red">Could not copy output. Please try again.</Text>}
            <Code id={contentId} block>{expanded ? text : truncateText(text, 12000)}</Code>
        </Box>
    );
}
