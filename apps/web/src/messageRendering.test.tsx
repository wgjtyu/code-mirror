import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import type { MessageBundle } from "./api";
import { messageGroupSegments } from "./messageRendering";

vi.mock("./ConsoleContext", () => ({
  useConsoleContext: () => ({ isMobileConsole: false }),
}));

const compaction: MessageBundle = {
  info: { id: "pim_compact", role: "compaction", time: Date.parse("2026-01-01T00:00:00Z") },
  parts: [{ id: "pim_compact:compaction", type: "compaction", summary: "## Goal\nShip the compacted session support.", tokensBefore: 12_000 }],
};

function renderCompaction() {
  const segments = messageGroupSegments([compaction], "dev_1", "proj_1", "/work/proj", "ses_1");
  return render(<MantineProvider>{segments.map((segment) => segment.node)}</MantineProvider>);
}

describe("compaction rendering", () => {
  it("keeps the summary collapsed until the reader expands it", async () => {
    renderCompaction();
    expect(screen.getByText("Context compacted")).toBeInTheDocument();
    expect(screen.getByText("Earlier context summarized from 12K tokens")).toBeInTheDocument();
    expect(screen.queryByText("Ship the compacted session support.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Expand compaction summary" }));
    expect(screen.getByText("Ship the compacted session support.")).toBeInTheDocument();
  });
});

const thinkingMessage: MessageBundle = {
  info: { id: "pim_thinking", role: "assistant", time: Date.parse("2026-01-01T00:00:00Z") },
  parts: [{ id: "pim_thinking:reasoning", type: "reasoning", text: "Inspect the cache before the answer." }],
};

const thinkingWithAnswer: MessageBundle = {
  info: { id: "pim_thinking_answer", role: "assistant", time: Date.parse("2026-01-01T00:00:01Z") },
  parts: [
    { id: "pim_thinking_answer:reasoning", type: "reasoning", text: "Inspect the cache before the answer." },
    { id: "pim_thinking_answer:text", type: "text", text: "The answer is ready." },
  ],
};

function ThinkingView({ message, streamingMessageId = "" }: { message: MessageBundle; streamingMessageId?: string }) {
  const segments = messageGroupSegments([message], "dev_1", "proj_1", "/work/proj", "ses_1", streamingMessageId);
  return (
    <MantineProvider>
      <MemoryRouter>{segments.map((segment) => segment.node)}</MemoryRouter>
    </MantineProvider>
  );
}

describe("thinking rendering", () => {
  it("keeps completed thinking collapsed until the reader expands it", async () => {
    render(<ThinkingView message={thinkingMessage} />);
    expect(screen.getByText("Thinking complete")).toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Expand thinking" }));
    expect(screen.getByText("Inspect the cache before the answer.")).toBeInTheDocument();
    // 展开后使用固定 8 行高度的滚动容器。
    expect(document.querySelector(".thinking-content")).not.toBeNull();
  });

  it("opens streaming thinking and collapses it when the stream finishes", () => {
    const view = render(<ThinkingView message={thinkingMessage} streamingMessageId="pim_thinking" />);
    expect(screen.getByText("Streaming thinking")).toBeInTheDocument();
    expect(screen.getByText("Inspect the cache before the answer.")).toBeInTheDocument();
    view.rerender(<ThinkingView message={thinkingMessage} />);
    expect(screen.getByText("Thinking complete")).toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
  });

  it("collapses thinking once a later visible part arrives", () => {
    render(<ThinkingView message={thinkingWithAnswer} streamingMessageId="pim_thinking_answer" />);
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    expect(screen.getByText("The answer is ready.")).toBeInTheDocument();
  });

  it("reopens completed thinking without auto-collapsing again", async () => {
    const view = render(<ThinkingView message={thinkingMessage} />);
    await userEvent.click(screen.getByRole("button", { name: "Expand thinking" }));
    view.rerender(<ThinkingView message={thinkingMessage} />);
    expect(screen.getByText("Inspect the cache before the answer.")).toBeInTheDocument();
  });
});

const thinkingWithTools: MessageBundle = {
  info: { id: "pim_thinking_tools", role: "assistant", time: Date.parse("2026-01-01T00:00:02Z") },
  parts: [
    { id: "pim_thinking_tools:reasoning", type: "reasoning", text: "Inspect the cache before the answer." },
    { id: "pim_thinking_tools:bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "all green" } },
    { id: "pim_thinking_tools:read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
  ],
};

describe("thinking and tool batch rendering", () => {
  it("keeps pure tool batches labeled as tool calls", () => {
    const toolsOnly: MessageBundle = {
      info: { id: "pim_tools", role: "assistant", time: Date.parse("2026-01-01T00:00:04Z") },
      parts: thinkingWithTools.parts.filter((part) => part.type === "tool"),
    };
    render(<ThinkingView message={toolsOnly} />);
    expect(screen.getByText("2 tool calls")).toBeInTheDocument();
    expect(screen.getByText("bash ×1 · read ×1")).toBeInTheDocument();
  });

  it("renders completed thinking as a sibling row inside the tool batch", async () => {
    const { container } = render(<ThinkingView message={thinkingWithTools} />);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
    expect(screen.getByText("2 tool calls + 1 thinking")).toBeInTheDocument();
    expect(screen.getByText("thinking ×1 · bash ×1 · read ×1")).toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Expand 2 tool calls + 1 thinking" }));
    expect(screen.getByText("Thinking")).toBeInTheDocument();
    expect(screen.getByText("Inspect the cache before the answer.")).toBeInTheDocument();
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("Read src/a.ts")).toBeInTheDocument();
  });

  it("expands the batch while thinking streams and collapses it when thinking completes", () => {
    const streamingMessage: MessageBundle = {
      info: { id: "pim_stream_tools", role: "assistant", time: Date.parse("2026-01-01T00:00:03Z") },
      parts: [
        { id: "pim_stream_tools:bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "all green" } },
        { id: "pim_stream_tools:reasoning", type: "reasoning", text: "Inspect the cache before the answer." },
      ],
    };
    const view = render(<ThinkingView message={streamingMessage} streamingMessageId="pim_stream_tools" />);
    expect(screen.getByText("Inspect the cache before the answer.")).toBeInTheDocument();
    expect(screen.getByText("1 tool call + 1 thinking")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Collapse 1 tool call + 1 thinking" })).toHaveAttribute("aria-expanded", "true");

    view.rerender(<ThinkingView message={streamingMessage} />);
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand 1 tool call + 1 thinking" })).toHaveAttribute("aria-expanded", "false");
  });
});
