import { createRef, type ComponentProps } from "react";
import { render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import type { MessageBundle } from "./api";
import { SubAgentMessageView } from "./SubAgentMessageView";

function defaultRenderBlocks(messages: MessageBundle[]) {
  return messages.flatMap((message) => message.parts
    .map((part, index) => {
      const type = (part as { type?: unknown }).type;
      const text = (part as { text?: unknown }).text;
      if (type === "text" && typeof text === "string" && text) {
        return { messageId: message.info.id, node: <span key={`${message.info.id}-${index}`}>{text}</span> as React.ReactNode };
      }
      return null;
    })
    .filter((segment) => segment !== null));
}

function renderView(props: Partial<ComponentProps<typeof SubAgentMessageView>> & { messages: MessageBundle[] }) {
  return render(
    <MantineProvider>
      <SubAgentMessageView
        loading={false}
        renderBlocks={defaultRenderBlocks}
        sessionId="ses_child_abc1234567"
        {...props}
      />
    </MantineProvider>,
  );
}

describe("SubAgentMessageView", () => {
  it("shows initial Loading state with sub-task loading copy and short session id", () => {
    renderView({ loading: true, messages: [] });
    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(screen.getByText("Loading sub-task messages...")).toBeInTheDocument();
    expect(screen.getByText(/session ses_chil\.\.\.4567/)).toBeInTheDocument();
    expect(document.querySelector('[role="status"][aria-live="polite"]')).toBeInTheDocument();
    expect(document.querySelector(".sub-agent-message-progress")).toBeNull();
  });

  it("shows Refreshing state plus a progress bar when loading with cached messages", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_cached", role: "assistant" }, parts: [{ type: "text", text: "cached" }] }];
    renderView({ loading: true, messages });
    expect(screen.getByText("Refreshing")).toBeInTheDocument();
    expect(document.querySelector(".sub-agent-message-progress")).not.toBeNull();
    expect(screen.getByText("cached")).toBeInTheDocument();
  });

  it("shows Load failed alert without trailing empty state when there are no cached messages", () => {
    renderView({ loading: false, messages: [], error: "boom" });
    expect(screen.getAllByText("Load failed").length).toBeGreaterThan(0);
    expect(screen.getByText("boom")).toBeInTheDocument();
    expect(screen.queryByText("No sub-task messages yet")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading sub-task messages...")).not.toBeInTheDocument();
    expect(document.querySelector(".sub-agent-message-progress")).toBeNull();
  });

  it("keeps cached messages visible alongside the Load failed alert", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_cached", role: "assistant" }, parts: [{ type: "text", text: "stale" }] }];
    renderView({ loading: false, messages, error: "boom" });
    expect(screen.getAllByText("Load failed").length).toBeGreaterThan(0);
    expect(screen.getByText("stale")).toBeInTheDocument();
    expect(screen.queryByText("No sub-task messages yet")).not.toBeInTheDocument();
  });

  it("shows empty copy when there are no messages and no loading or error", () => {
    renderView({ loading: false, messages: [] });
    expect(screen.getByText("No sub-task messages yet")).toBeInTheDocument();
    expect(screen.getByText("Messages will appear here as the sub-task runs.")).toBeInTheDocument();
    expect(screen.getByText("No messages")).toBeInTheDocument();
  });

  it("shows the singular message count label with a short session id when only one message is loaded", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "solo" }] }];
    renderView({ loading: false, messages });
    expect(screen.getByText("1 message")).toBeInTheDocument();
    expect(screen.getByText(/session ses_chil\.\.\.4567/)).toBeInTheDocument();
    const status = document.querySelector('[role="status"][aria-live="polite"]');
    expect(status?.textContent).toContain("1 sub-agent message loaded");
  });

  it("shows the plural message count label when multiple messages are loaded", () => {
    const messages: MessageBundle[] = [
      { info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "hello" }] },
      { info: { id: "msg_2", role: "user" }, parts: [{ type: "text", text: "hi" }] },
    ];
    renderView({ loading: false, messages });
    expect(screen.getByText("2 messages")).toBeInTheDocument();
    const status = document.querySelector('[role="status"][aria-live="polite"]');
    expect(status?.textContent).toContain("2 sub-agent messages loaded");
  });

  it("renders messages with the shared message-card and message-role-badge", () => {
    const messages: MessageBundle[] = [
      { info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "first" }] },
      { info: { id: "msg_2", role: "user" }, parts: [{ type: "text", text: "second" }] },
    ];
    renderView({
      loading: false,
      messages,
      renderBlocks: (messages) => messages.map((message) => ({ messageId: message.info.id, node: <span key={message.info.id} data-testid={`block-${message.info.id}`}>{message.info.id}</span> })),
    });
    const cards = document.querySelectorAll(".message-card");
    expect(cards.length).toBe(2);
    expect(document.querySelectorAll(".message-role-badge").length).toBeGreaterThan(0);
    expect(screen.getByTestId("block-msg_1")).toBeInTheDocument();
    expect(screen.getByTestId("block-msg_2")).toBeInTheDocument();
  });

  it("does not render legacy timeline/message-item classes", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "first" }] }];
    renderView({ loading: false, messages });
    expect(document.querySelector(".sub-agent-execution-list")).toBeNull();
    expect(document.querySelector(".sub-agent-message-item")).toBeNull();
    expect(document.querySelector(".sub-agent-message-dot")).toBeNull();
    expect(document.querySelector(".sub-agent-message-role-tag")).toBeNull();
    expect(document.querySelector(".sub-agent-page-header")).toBeNull();
  });

  it("honors an explicit status override for Modal surfaces", () => {
    renderView({ loading: false, messages: [], status: { label: "Completed", tone: "completed" } });
    expect(screen.getByText("Completed")).toBeInTheDocument();
    const view = document.querySelector(".sub-agent-message-view");
    expect(view).not.toBeNull();
    expect(within(view as HTMLElement).getByText("Completed")).toHaveClass("sub-agent-status-text");
    expect(within(view as HTMLElement).getByText("Completed").className).toContain("status-completed");
  });

  it("keeps refreshing progress separate from the modal-supplied execution status label", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_cached", role: "assistant" }, parts: [{ type: "text", text: "x" }] }];
    renderView({ loading: true, messages, status: { label: "Running", tone: "running" } });
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(document.querySelector(".sub-agent-message-progress")).not.toBeNull();
  });

  it("wraps only the message feed in a viewport Box when viewportClassName/ref are supplied", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const messages: MessageBundle[] = [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "feed content" }] }];
    renderView({
      loading: false,
      messages,
      viewportClassName: "sub-agent-modal-viewport",
      viewportRef,
    });
    const viewport = document.querySelector(".sub-agent-modal-viewport");
    expect(viewport).not.toBeNull();
    expect(viewportRef.current).toBe(viewport);
    expect(viewport?.querySelector(".message-feed")).not.toBeNull();
    expect(viewport?.querySelector(".sub-agent-compact-meta")).toBeNull();
    expect(viewport?.querySelector(".sub-agent-compact-alert")).toBeNull();
    expect(viewport?.querySelector(".sub-agent-message-progress")).toBeNull();
  });

  it("renders MessageFeed directly when no viewport wrapper is requested", () => {
    const messages: MessageBundle[] = [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "page content" }] }];
    renderView({ loading: false, messages });
    expect(document.querySelector(".sub-agent-modal-viewport")).toBeNull();
    expect(document.querySelector(".message-feed")).not.toBeNull();
    const view = document.querySelector(".sub-agent-message-view");
    expect(view?.querySelector(".sub-agent-compact-meta")).not.toBeNull();
    expect(view?.querySelector(".message-feed")).not.toBeNull();
  });
});
