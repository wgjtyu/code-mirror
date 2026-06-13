import { FormEvent, KeyboardEvent, RefObject } from "react";
import { Box, Button, SegmentedControl, Text, Textarea, Tooltip } from "@mantine/core";
import { PromptAgent, SendShortcut } from "./store";

export function Composer({
  busy,
  disabled,
  onAgentChange,
  onKeyDown,
  onPromptChange,
  onSubmit,
  prompt,
  promptAgent,
  promptInputRef,
  sendShortcut,
  sendShortcutLabel,
}: {
  busy: boolean;
  disabled: boolean;
  onAgentChange: (value: PromptAgent) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPromptChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  prompt: string;
  promptAgent: PromptAgent;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
}) {
  return (
    <form onSubmit={onSubmit} className="composer">
      <Box className="composer-main">
        <Textarea ref={promptInputRef} minRows={4} value={prompt} onChange={(event) => onPromptChange(event.currentTarget.value)} onKeyDown={onKeyDown} placeholder="Ask opencode to work in the selected project..." />
      </Box>
      <Box className="composer-side">
        <Button className="composer-send" type="submit" disabled={disabled} loading={busy}>Send</Button>
        <Text size="xs" c="dimmed" ta="center">Send: {sendShortcutLabel(sendShortcut)}</Text>
        <Box className="composer-mode" data-mode={promptAgent}>
          <SegmentedControl
            size="xs"
            value={promptAgent}
            onChange={(value) => onAgentChange(value as PromptAgent)}
            data={[
              { label: <Tooltip label="Ctrl+J" withArrow><span>Plan</span></Tooltip>, value: "plan" },
              { label: <Tooltip label="Ctrl+K" withArrow><span>Build</span></Tooltip>, value: "build" },
            ]}
          />
        </Box>
      </Box>
    </form>
  );
}
