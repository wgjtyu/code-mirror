import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer";

function makeFile(name: string, type: string, size = 1024, lastModified = 1234): File {
  const blob = new Blob([new Uint8Array(size)], { type });
  return new File([blob], name, { type, lastModified });
}

describe("Composer", () => {
  const defaultProps = {
    attachmentsDisabled: false,
    busy: false,
    disabled: false,
    onAgentChange: vi.fn(),
    onAttachmentsChange: vi.fn(),
    onAttachmentError: vi.fn(),
    onKeyDown: vi.fn(),
    onPromptChange: vi.fn(),
    onSubmit: vi.fn(),
    prompt: "",
    promptAttachments: [],
    promptAgent: "build" as const,
    promptInputRef: createRef<HTMLTextAreaElement>(),
    sendShortcut: "shift-enter" as const,
    sendShortcutLabel: () => "Shift Enter",
  };

  it("renders textarea and side controls with correct structure", () => {
    render(
      <MantineProvider>
        <Composer {...defaultProps} />
      </MantineProvider>,
    );

    const textarea = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    expect(textarea).toBeInTheDocument();
    expect(textarea).toHaveAttribute("enterKeyHint", "send");
    expect(screen.getByLabelText("Attach image")).toBeInTheDocument();
    expect(screen.getByLabelText("Send prompt")).toBeInTheDocument();
    expect(screen.getByText("Plan")).toBeInTheDocument();
    expect(screen.getByText("Build")).toBeInTheDocument();
  });

  it("hides the send button on mobile and keeps the keyboard send hint", () => {
    render(
      <MantineProvider>
        <Composer {...defaultProps} isMobile={true} />
      </MantineProvider>,
    );

    expect(screen.getByPlaceholderText("Ask opencode to work in the selected project...")).toHaveAttribute("enterKeyHint", "send");
    expect(screen.queryByLabelText("Send prompt")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Attach image")).toBeInTheDocument();
  });

  it("hides the Pi side controls on mobile", () => {
    const { container } = render(
      <MantineProvider>
        <Composer {...defaultProps} isMobile={true} piTextOnly={true} />
      </MantineProvider>,
    );

    expect(screen.queryByLabelText("Send prompt")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Attach image")).not.toBeInTheDocument();
    expect(container.querySelector(".composer-side-controls")).toBeNull();
  });

  it("renders a text-only Pi composer", () => {
    render(
      <MantineProvider>
        <Composer {...defaultProps} piTextOnly={true} />
      </MantineProvider>,
    );

    expect(screen.getByPlaceholderText("Ask Pi to work in the selected project...")).toBeInTheDocument();
    expect(screen.queryByLabelText("Attach image")).not.toBeInTheDocument();
    expect(screen.queryByText("Plan")).not.toBeInTheDocument();
    expect(screen.queryByText("Build")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Send prompt")).toBeInTheDocument();
  });

  it("has composer-side-controls container with plan/build and bottom row", () => {
    const { container } = render(
      <MantineProvider>
        <Composer {...defaultProps} />
      </MantineProvider>,
    );

    const form = container.querySelector("form.composer");
    expect(form).toBeInTheDocument();

    const sideControls = form?.querySelector(".composer-side-controls");
    expect(sideControls).toBeInTheDocument();

    const bottomRow = sideControls?.querySelector(".composer-bottom-row");
    expect(bottomRow).toBeInTheDocument();

    expect(bottomRow?.querySelector(".composer-image-button")).toBeInTheDocument();
    expect(bottomRow?.querySelector(".composer-send")).toBeInTheDocument();
  });

  it("image and send buttons are icon-only without visible text", () => {
    render(
      <MantineProvider>
        <Composer {...defaultProps} />
      </MantineProvider>,
    );

    const imageButton = screen.getByLabelText("Attach image");
    const sendButton = screen.getByLabelText("Send prompt");

    expect(imageButton.querySelector(".composer-action-text")).toBeNull();
    expect(sendButton.querySelector(".composer-action-text")).toBeNull();
  });

  it("maintains aria labels and calls onSubmit", () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    render(
      <MantineProvider>
        <Composer {...defaultProps} onSubmit={onSubmit} />
      </MantineProvider>,
    );

    const sendButton = screen.getByLabelText("Send prompt");
    fireEvent.click(sendButton);
    expect(onSubmit).toHaveBeenCalled();
  });

  it("accepts allowed image MIME types", () => {
    const onAttachmentsChange = vi.fn();
    render(
      <MantineProvider>
        <Composer {...defaultProps} onAttachmentsChange={onAttachmentsChange} />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toContain("image/png");
    expect(input.accept).toContain("image/jpeg");
    expect(input.accept).toContain("image/webp");
    expect(input.accept).toContain("image/gif");
  });

  it("rejects unsupported MIME types and surfaces an error", () => {
    const onAttachmentsChange = vi.fn();
    const onAttachmentError = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          onAttachmentsChange={onAttachmentsChange}
          onAttachmentError={onAttachmentError}
        />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [makeFile("doc.svg", "image/svg+xml")] } });

    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(onAttachmentError).toHaveBeenCalled();
  });

  it("ignores paste when attachments are disabled", () => {
    const onAttachmentsChange = vi.fn();
    render(
      <MantineProvider>
        <Composer {...defaultProps} attachmentsDisabled={true} onAttachmentsChange={onAttachmentsChange} />
      </MantineProvider>,
    );

    const textarea = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("a.png", "image/png")] } as unknown as DataTransfer,
    });

    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("ignores paste when busy", () => {
    const onAttachmentsChange = vi.fn();
    render(
      <MantineProvider>
        <Composer {...defaultProps} busy={true} onAttachmentsChange={onAttachmentsChange} />
      </MantineProvider>,
    );

    const textarea = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("a.png", "image/png")] } as unknown as DataTransfer,
    });

    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("deduplicates identical files within the same batch", () => {
    const onAttachmentsChange = vi.fn();
    render(
      <MantineProvider>
        <Composer {...defaultProps} onAttachmentsChange={onAttachmentsChange} />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const dup = makeFile("dup.png", "image/png", 5000, 9999);
    fireEvent.change(input, { target: { files: [dup, dup] } });

    expect(onAttachmentsChange).toHaveBeenCalledTimes(1);
    expect(onAttachmentsChange.mock.calls[0][0]).toHaveLength(1);
  });

  it("deduplicates against existing attachments", () => {
    const onAttachmentsChange = vi.fn();
    const existing = makeFile("a.png", "image/png", 5000, 9999);
    render(
      <MantineProvider>
        <Composer {...defaultProps} promptAttachments={[existing]} onAttachmentsChange={onAttachmentsChange} />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [makeFile("a.png", "image/png", 5000, 9999)] } });

    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("enforces max 4 attachments", () => {
    const onAttachmentsChange = vi.fn();
    const onAttachmentError = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          onAttachmentsChange={onAttachmentsChange}
          onAttachmentError={onAttachmentError}
        />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const files = Array.from({ length: 6 }, (_, i) =>
      makeFile(`img${i}.png`, "image/png", 100, i),
    );
    fireEvent.change(input, { target: { files } });

    expect(onAttachmentsChange).toHaveBeenCalledTimes(1);
    expect(onAttachmentsChange.mock.calls[0][0]).toHaveLength(4);
    expect(onAttachmentError).toHaveBeenCalled();
  });

  it("enforces per-file size limit and reports error", () => {
    const onAttachmentsChange = vi.fn();
    const onAttachmentError = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          onAttachmentsChange={onAttachmentsChange}
          onAttachmentError={onAttachmentError}
        />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const huge = new File([new Uint8Array(9 * 1024 * 1024)], "huge.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [huge] } });

    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(onAttachmentError).toHaveBeenCalled();
  });

  it("removes an attachment when its badge close button is clicked", () => {
    const onAttachmentsChange = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          promptAttachments={[makeFile("a.png", "image/png", 1000, 1)]}
          onAttachmentsChange={onAttachmentsChange}
        />
      </MantineProvider>,
    );

    const removeButton = screen.getByLabelText("Remove a.png");
    fireEvent.click(removeButton);

    expect(onAttachmentsChange).toHaveBeenCalledWith([]);
  });

  it("adds PNG from a mixed PNG+SVG batch and reports SVG rejection", () => {
    const onAttachmentsChange = vi.fn();
    const onAttachmentError = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          onAttachmentsChange={onAttachmentsChange}
          onAttachmentError={onAttachmentError}
        />
      </MantineProvider>,
    );

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, {
      target: { files: [makeFile("good.png", "image/png"), makeFile("bad.svg", "image/svg+xml")] },
    });

    expect(onAttachmentsChange).toHaveBeenCalledTimes(1);
    expect(onAttachmentsChange.mock.calls[0][0]).toHaveLength(1);
    expect(onAttachmentsChange.mock.calls[0][0][0].name).toBe("good.png");
    expect(onAttachmentError).toHaveBeenCalled();
  });

  it("adds PNG from a mixed PNG+SVG paste and reports rejection", () => {
    const onAttachmentsChange = vi.fn();
    const onAttachmentError = vi.fn();
    render(
      <MantineProvider>
        <Composer
          {...defaultProps}
          onAttachmentsChange={onAttachmentsChange}
          onAttachmentError={onAttachmentError}
        />
      </MantineProvider>,
    );

    const textarea = screen.getByPlaceholderText("Ask opencode to work in the selected project...");
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("good.png", "image/png"), makeFile("bad.svg", "image/svg+xml")] } as unknown as DataTransfer,
    });

    expect(onAttachmentsChange).toHaveBeenCalledTimes(1);
    expect(onAttachmentsChange.mock.calls[0][0]).toHaveLength(1);
    expect(onAttachmentsChange.mock.calls[0][0][0].name).toBe("good.png");
    expect(onAttachmentError).toHaveBeenCalled();
  });
});
