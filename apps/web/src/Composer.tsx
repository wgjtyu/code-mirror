import {
  ClipboardEvent,
  FormEvent,
  KeyboardEvent,
  RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Badge, Box, Button, Group, SegmentedControl, Textarea, Tooltip } from "@mantine/core";
import { IconPhotoPlus, IconSend2 } from "@tabler/icons-react";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  validateAttachmentFiles,
} from "./promptAttachmentDraftDb";
import { PromptAgent, SendShortcut } from "./store";

export function Composer({
  attachmentsDisabled,
  busy,
  disabled,
  isMobile = false,
  onAgentChange,
  onAttachmentsChange,
  onAttachmentError,
  onPromptBlur,
  onPromptFocus,
  onKeyDown,
  onPromptChange,
  onSubmit,
  prompt,
  promptAttachments,
  promptAgent,
  promptInputRef,
  piTextOnly = false,
  sendShortcut,
  sendShortcutLabel,
}: {
  attachmentsDisabled: boolean;
  busy: boolean;
  disabled: boolean;
  isMobile?: boolean;
  onAgentChange: (value: PromptAgent) => void;
  onAttachmentsChange: (files: File[]) => void;
  onAttachmentError?: (message: string) => void;
  onPromptBlur?: () => void;
  onPromptFocus?: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPromptChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  prompt: string;
  promptAttachments: File[];
  promptAgent: PromptAgent;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  piTextOnly?: boolean;
  sendShortcut: SendShortcut;
  sendShortcutLabel: (shortcut: SendShortcut) => string;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(prompt);

  useEffect(() => {
    setDraft(prompt);
  }, [prompt]);

  function addAttachments(files: FileList | File[]) {
    if (attachmentsDisabled || busy) return;
    const combined = [...promptAttachments, ...Array.from(files)];
    const { valid, rejected } = validateAttachmentFiles(combined);
    if (rejected.length > 0) {
      const reasons = Array.from(new Set(rejected.map((r) => r.reason)));
      onAttachmentError?.(`Could not add ${rejected.length} file${rejected.length > 1 ? "s" : ""}: ${reasons.join(", ")}.`);
    }
    if (valid.length !== promptAttachments.length) {
      onAttachmentsChange(valid);
    }
  }

  function removeAttachment(index: number) {
    onAttachmentsChange(promptAttachments.filter((_, current) => current !== index));
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (attachmentsDisabled || busy) return;
    if (event.clipboardData.files.length > 0)
      addAttachments(event.clipboardData.files);
  }

  const hasSideControls = !piTextOnly || !isMobile;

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
          onChange={(event) => {
            const value = event.currentTarget.value;
            setDraft(value);
            onPromptChange(value);
          }}
          onFocus={onPromptFocus}
          onKeyDown={onKeyDown}
          onPaste={handlePaste}
          placeholder={
            piTextOnly
              ? "Ask Pi to work in the selected project..."
              : "Ask opencode to work in the selected project..."
          }
          enterKeyHint="send"
        />
        {!piTextOnly && promptAttachments.length > 0 && (
          <Group gap="xs" mt="xs">
            {promptAttachments.map((file, index) => (
              <Badge key={fileKey(file)} color="blue" variant="light" rightSection={<button className="attachment-remove" type="button" aria-label={`Remove ${file.name}`} onClick={() => removeAttachment(index)}>x</button>}>
                {file.name}
              </Badge>
            ))}
          </Group>
        )}
      </Box>
      {hasSideControls && (
        <div className="composer-side-controls">
          {!piTextOnly && (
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
          )}
          <div className="composer-bottom-row">
            {!piTextOnly && (
              <>
                <input ref={fileInputRef} type="file" accept={ALLOWED_ATTACHMENT_MIME_TYPES.join(",")} multiple hidden onChange={(event) => { if (event.currentTarget.files) addAttachments(event.currentTarget.files); event.currentTarget.value = ""; }} />
                <Tooltip label="Attach image" withArrow>
                  <Button className="composer-image-button" type="button" variant="light" disabled={busy || attachmentsDisabled} onClick={() => fileInputRef.current?.click()} aria-label="Attach image">
                    <IconPhotoPlus className="composer-action-icon" size={20} stroke={2.2} />
                  </Button>
                </Tooltip>
              </>
            )}
            {!isMobile && (
              <Tooltip label={`Send: ${sendShortcutLabel(sendShortcut)}`} withArrow>
                <span>
                  <Button className="composer-send" type="submit" disabled={disabled} loading={busy} aria-label="Send prompt">
                    <IconSend2 className="composer-action-icon" size={20} stroke={2.2} />
                  </Button>
                </span>
              </Tooltip>
            )}
          </div>
        </div>
      )}
    </form>
  );
}

function fileKey(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}
