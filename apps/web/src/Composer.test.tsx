import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer";

describe("Composer", () => {
  const defaultProps = {
    attachmentsDisabled: false,
    busy: false,
    disabled: false,
    onAgentChange: vi.fn(),
    onAttachmentsChange: vi.fn(),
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
});
