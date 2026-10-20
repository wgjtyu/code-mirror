import { FormEvent, KeyboardEvent, RefObject, useEffect, useState } from "react";
import { Box, Button, Tooltip, Textarea } from "@mantine/core";
import { IconSend2 } from "@tabler/icons-react";
import { SendShortcut } from "./store";

export function Composer({
  busy,
  disabled,
  isMobile = false,
  onPromptBlur,
  onPromptFocus,
  onKeyDown,
  onPromptChange,
  onSubmit,
  prompt,
  promptInputRef,
  sendShortcut,
  sendShortcutLabel,
}: {
  busy: boolean;
  disabled: boolean;
  isMobile?: boolean;
  onPromptBlur?: () => void;
  onPromptFocus?: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPromptChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  prompt: string;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
}) {
  const [draft, setDraft] = useState(prompt);
  useEffect(() => setDraft(prompt), [prompt]);
  return (
    <form onSubmit={onSubmit} className="composer">
      <Box className="composer-main">
        <Textarea
          aria-label="Message prompt"
          ref={promptInputRef}
          autosize
          minRows={2}
          maxRows={8}
          value={draft}
          onBlur={onPromptBlur}
          onChange={(event) => { const value = event.currentTarget.value; setDraft(value); onPromptChange(value); }}
          onFocus={onPromptFocus}
          onKeyDown={onKeyDown}
          placeholder="Ask Pi to work in the selected project..."
          enterKeyHint="send"
        />
      </Box>
      {!isMobile && (
        <div className="composer-side-controls">
          <div className="composer-bottom-row">
            <Tooltip label={`Send: ${sendShortcutLabel(sendShortcut)}`} withArrow>
              <span>
                <Button className="composer-send" type="submit" disabled={disabled} loading={busy} aria-label="Send prompt">
                  <IconSend2 className="composer-action-icon" size={20} stroke={2.2} />
                </Button>
              </span>
            </Tooltip>
          </div>
        </div>
      )}
    </form>
  );
}
