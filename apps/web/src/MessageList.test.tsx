import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import type { MessageBundle } from "./api";
import { MessageList } from "./MessageList";

const userMessage: MessageBundle = {
  info: { id: "pim_user", role: "user", time: Date.parse("2026-01-01T00:00:00Z") },
  parts: [{ id: "pim_user:text", type: "text", text: "try another approach" }],
};

const assistantMessage: MessageBundle = {
  info: { id: "pim_assistant", role: "assistant", time: Date.parse("2026-01-01T00:00:01Z") },
  parts: [{ id: "pim_assistant:text", type: "text", text: "done" }],
};

function renderMessages(messages: MessageBundle[], options: { branchPending?: boolean; onForkMessage?: (messageId: string) => void } = {}) {
  const viewportRef = createRef<HTMLDivElement>();
  return render(
    <MantineProvider>
      <MessageList
        canPrintMessage={() => false}
        branchPending={options.branchPending}
        loading={false}
        messages={messages}
        onForkMessage={options.onForkMessage}
        renderBlocks={(items) => items.map((message) => ({
          messageId: message.info.id,
          node: <div key={message.info.id}>{String(message.parts[0]?.text ?? "")}</div>,
        }))}
        viewportRef={viewportRef}
      />
    </MantineProvider>,
  );
}

describe("MessageList session fork", () => {
  it("offers fork on user messages and sends the public message id", async () => {
    const onFork = vi.fn();
    renderMessages([userMessage, assistantMessage], { onForkMessage: onFork });
    const button = screen.getByRole("button", { name: "Fork session from this message" });
    await userEvent.click(button);
    expect(onFork).toHaveBeenCalledWith("pim_user");
    expect(screen.getAllByRole("button", { name: "Fork session from this message" })).toHaveLength(1);
  });

  it("disables fork while a branch request is pending", () => {
    renderMessages([userMessage], { branchPending: true, onForkMessage: vi.fn() });
    expect(screen.getByRole("button", { name: "Fork session from this message" })).toBeDisabled();
  });

  it("does not offer fork without a callback", () => {
    renderMessages([userMessage]);
    expect(screen.queryByRole("button", { name: "Fork session from this message" })).not.toBeInTheDocument();
  });
});
