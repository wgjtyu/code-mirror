import { describe, expect, it, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { fireEvent, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { Composer } from "./Composer";

describe("Composer attachments", () => {
  it("adds a selected text file and calls the change handler", async () => {
    const onAttachmentsChange = vi.fn();
    const { container } = render(
      <MantineProvider>
        <Composer
          attachments={[]}
          busy={false}
          disabled
          onAttachmentsChange={onAttachmentsChange}
          onKeyDown={() => undefined}
          onPromptChange={() => undefined}
          onSubmit={(event) => event.preventDefault()}
          prompt=""
          promptInputRef={createRef<HTMLTextAreaElement>()}
          sendShortcut="meta-enter"
          sendShortcutLabel={() => "Mod+Enter"}
        />
      </MantineProvider>,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["hello"], "note.txt", { type: "text/plain", lastModified: 1 })] } });
    await waitFor(() => expect(onAttachmentsChange).toHaveBeenCalledTimes(1));
    expect(onAttachmentsChange.mock.calls[0][0][0]).toMatchObject({ name: "note.txt", mime: "text/plain", kind: "text" });
  });

  it("shows attachment names and removes them", async () => {
    const onAttachmentsChange = vi.fn();
    const attachment = {
      id: "a",
      sourceKey: "a",
      name: "note.txt",
      mime: "text/plain",
      dataBase64: "aGVsbG8=",
      kind: "text" as const,
      size: 5,
    };
    const { getByText, getByLabelText } = render(
      <MantineProvider>
        <Composer
          attachments={[attachment]}
          busy={false}
          disabled={false}
          onAttachmentsChange={onAttachmentsChange}
          onKeyDown={() => undefined}
          onPromptChange={() => undefined}
          onSubmit={(event) => event.preventDefault()}
          prompt="look"
          promptInputRef={createRef<HTMLTextAreaElement>()}
          sendShortcut="meta-enter"
          sendShortcutLabel={() => "Mod+Enter"}
        />
      </MantineProvider>,
    );
    expect(getByText("note.txt")).toBeInTheDocument();
    await userEvent.click(getByLabelText("Remove note.txt"));
    expect(onAttachmentsChange).toHaveBeenCalledWith([]);
  });
});
