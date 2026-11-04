import { ClipboardEvent, DragEvent, FormEvent, KeyboardEvent, RefObject, useEffect, useRef, useState } from "react";
import { ActionIcon, Box, Button, Group, Text, Textarea, Tooltip } from "@mantine/core";
import { IconFileText, IconPaperclip, IconSend2, IconX } from "@tabler/icons-react";
import { SendShortcut } from "./store";
import { formatPromptAttachmentSize, preparePromptAttachmentFiles, type PromptAttachment } from "./promptAttachments";

export function Composer({
  attachments,
  attachmentsDisabled = false,
  busy,
  disabled,
  isMobile = false,
  onAttachmentsChange,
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
  attachments: PromptAttachment[];
  attachmentsDisabled?: boolean;
  busy: boolean;
  disabled: boolean;
  isMobile?: boolean;
  onAttachmentsChange: (attachments: PromptAttachment[]) => void;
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
  const [attachmentError, setAttachmentError] = useState("");
  const [addingFiles, setAddingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => setDraft(prompt), [prompt]);

  async function addFiles(files: File[]) {
    if (files.length === 0 || attachmentsDisabled || addingFiles) return;
    setAddingFiles(true);
    setAttachmentError("");
    try {
      onAttachmentsChange(await preparePromptAttachmentFiles(files, attachments));
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : "Could not attach this file.");
    } finally {
      setAddingFiles(false);
    }
  }

  function removeAttachment(id: string) {
    setAttachmentError("");
    onAttachmentsChange(attachments.filter((attachment) => attachment.id !== id));
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  return (
    <form onSubmit={onSubmit} className="composer" onDrop={handleDrop} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}>
      <Box className="composer-main">
        <Group className="composer-attachment-row" gap={6} wrap="nowrap">
          <Tooltip label="Attach images or text files" withArrow>
            <ActionIcon
              type="button"
              className="composer-image-button"
              variant="light"
              aria-label="Attach files"
              disabled={attachmentsDisabled}
              loading={addingFiles}
              onClick={() => fileInputRef.current?.click()}
            >
              <IconPaperclip className="composer-action-icon" size={18} stroke={2} />
            </ActionIcon>
          </Tooltip>
          <input
            ref={fileInputRef}
            className="composer-file-input"
            type="file"
            multiple
            hidden
            accept="image/*,text/*,.md,.json,.log,.yaml,.yml,.csv,.toml,.ini,.cfg,.conf,.env,.gitignore,.dockerignore,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.h,.cpp,.css,.html,.sh,.sql"
            onChange={(event) => {
              void addFiles(Array.from(event.currentTarget.files || []));
              event.currentTarget.value = "";
            }}
          />
          {attachments.length > 0 && (
            <Group className="composer-attachments" gap={6} wrap="nowrap">
              {attachments.map((attachment) => (
                <Box key={attachment.id} className="composer-attachment" data-kind={attachment.kind}>
                  {attachment.previewURL ? (
                    <img className="composer-attachment-thumb" src={attachment.previewURL} alt="" />
                  ) : (
                    <IconFileText className="composer-attachment-icon" size={16} stroke={1.8} />
                  )}
                  <Box className="composer-attachment-meta">
                    <Text className="composer-attachment-name" size="xs" title={attachment.name}>{attachment.name}</Text>
                    <Text className="composer-attachment-size" size="10px" c="dimmed">{formatPromptAttachmentSize(attachment.size)}</Text>
                  </Box>
                  <button type="button" className="composer-attachment-remove" aria-label={`Remove ${attachment.name}`} onClick={() => removeAttachment(attachment.id)}>
                    <IconX size={12} stroke={2.2} />
                  </button>
                </Box>
              ))}
            </Group>
          )}
        </Group>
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
          onPaste={handlePaste}
          placeholder="Ask Pi to work in the selected project..."
          enterKeyHint="send"
        />
        {attachmentError && <Text className="composer-attachment-error" role="alert" size="xs" c="red">{attachmentError}</Text>}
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
