import { ClipboardEvent, FormEvent, KeyboardEvent, RefObject, useRef } from "react";
import { Badge, Box, Button, Group, SegmentedControl, Textarea, Tooltip } from "@mantine/core";
import { IconPhotoPlus, IconSend2 } from "@tabler/icons-react";
import { PromptAgent, SendShortcut } from "./store";

export function Composer({
  attachmentsDisabled,
  busy,
  disabled,
  onAgentChange,
  onAttachmentsChange,
  onPromptBlur,
  onKeyDown,
  onPromptFocus,
  onPromptChange,
  onSubmit,
  prompt,
  promptAttachments,
  promptAgent,
  promptInputRef,
  sendShortcut,
  sendShortcutLabel,
}: {
  attachmentsDisabled: boolean;
  busy: boolean;
  disabled: boolean;
  onAgentChange: (value: PromptAgent) => void;
  onAttachmentsChange: (files: File[]) => void;
  onPromptBlur?: () => void;
  onPromptFocus?: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPromptChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  prompt: string;
  promptAttachments: File[];
  promptAgent: PromptAgent;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  function addAttachments(files: FileList | File[]) {
    const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return;
    const existing = new Set(promptAttachments.map(fileKey));
    const next = [...promptAttachments];
    for (const image of images) {
      if (existing.has(fileKey(image))) continue;
      next.push(image);
    }
    onAttachmentsChange(next.slice(0, 4));
  }

  function removeAttachment(index: number) {
    onAttachmentsChange(promptAttachments.filter((_, current) => current !== index));
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (event.clipboardData.files.length > 0) addAttachments(event.clipboardData.files);
  }

  return (
    <form onSubmit={onSubmit} className="composer">
      <Box className="composer-main">
        <Textarea
          ref={promptInputRef}
          minRows={4}
          value={prompt}
          onBlur={onPromptBlur}
          onChange={(event) => {
            onPromptChange(event.currentTarget.value);
          }}
          onFocus={onPromptFocus}
          onKeyDown={onKeyDown}
          onPaste={handlePaste}
          placeholder="Ask opencode to work in the selected project..."
        />
        {promptAttachments.length > 0 && (
          <Group gap="xs" mt="xs">
            {promptAttachments.map((file, index) => (
              <Badge key={fileKey(file)} color="blue" variant="light" rightSection={<button className="attachment-remove" type="button" aria-label={`Remove ${file.name}`} onClick={() => removeAttachment(index)}>x</button>}>
                {file.name}
              </Badge>
            ))}
          </Group>
        )}
      </Box>
      <Group className="composer-actions" justify="space-between" align="center" wrap="nowrap">
        <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(event) => { if (event.currentTarget.files) addAttachments(event.currentTarget.files); event.currentTarget.value = ""; }} />
        <Button className="composer-image-button" type="button" variant="light" disabled={busy || attachmentsDisabled} onClick={() => fileInputRef.current?.click()} aria-label="Attach image">
          <IconPhotoPlus className="composer-action-icon" size={18} stroke={2.2} />
          <span className="composer-action-text">Image</span>
        </Button>
        <Group className="composer-submit-group" gap="xs" align="center" wrap="nowrap">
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
          <Tooltip label={`Send: ${sendShortcutLabel(sendShortcut)}`} withArrow>
            <span>
              <Button className="composer-send" type="submit" disabled={disabled} loading={busy} aria-label="Send prompt">
                <IconSend2 className="composer-action-icon" size={18} stroke={2.2} />
                <span className="composer-action-text">Send</span>
              </Button>
            </span>
          </Tooltip>
        </Group>
      </Group>
    </form>
  );
}

function fileKey(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}
