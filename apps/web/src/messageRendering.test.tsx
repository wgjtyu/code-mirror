import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, useLocation } from "react-router";
import type { MessageBundle } from "./api";
import { messageGroupSegments } from "./messageRendering";

const mockConsoleState = vi.hoisted(() => ({ mobile: false }));

vi.mock("./ConsoleContext", () => ({
  useConsoleContext: () => ({ isMobileConsole: mockConsoleState.mobile }),
}));

afterEach(() => {
  mockConsoleState.mobile = false;
});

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
    // Markdown 渲染器按需加载，展开后内容异步就绪。
    expect(await screen.findByText("Ship the compacted session support.")).toBeInTheDocument();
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
      <MemoryRouter>
        <LocationProbe />
        {segments.map((segment) => segment.node)}
      </MemoryRouter>
    </MantineProvider>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

describe("thinking rendering", () => {
  it("renders completed thinking as one row and opens it in a dialog", async () => {
    render(<ThinkingView message={thinkingMessage} />);
    expect(screen.getByText("complete")).toBeInTheDocument();
    expect(screen.queryByText("Thinking complete")).not.toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    const openButton = screen.getByRole("button", { name: "Open thinking details" });
    expect(openButton).toHaveAttribute("aria-haspopup", "dialog");

    await userEvent.click(openButton);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Inspect the cache before the answer.")).toBeInTheDocument();
  });

  it("keeps streaming thinking to one row and opens its current content", async () => {
    render(<ThinkingView message={thinkingMessage} streamingMessageId="pim_thinking" />);
    expect(screen.getByText("live")).toBeInTheDocument();
    expect(screen.queryByText("Streaming thinking")).not.toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Open thinking details" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Inspect the cache before the answer.")).toBeInTheDocument();
  });

  it("keeps thinking as one row once a later visible part arrives", () => {
    render(<ThinkingView message={thinkingWithAnswer} streamingMessageId="pim_thinking_answer" />);
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    expect(screen.getByText("The answer is ready.")).toBeInTheDocument();
    expect(screen.getByText("complete")).toBeInTheDocument();
    expect(screen.queryByText("Thinking complete")).not.toBeInTheDocument();
  });

  it("navigates to the thinking detail page on mobile", async () => {
    mockConsoleState.mobile = true;
    render(<ThinkingView message={thinkingMessage} />);

    await userEvent.click(screen.getByRole("button", { name: "Open thinking details" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/devices/dev_1/projects/proj_1/sessions/ses_1/thinking/pim_thinking/${encodeURIComponent("pim_thinking:reasoning")}`,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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

const toolMessage: MessageBundle = {
  info: { id: "pim_tool", role: "assistant", time: Date.parse("2026-01-01T00:00:05Z") },
  parts: [{ id: "pim_tool:bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "all green" } }],
};

describe("tool rendering", () => {
  it("renders a tool as one row and opens details in a dialog", async () => {
    render(<ThinkingView message={toolMessage} />);
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.queryByText("bash")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Expand npm test" })).not.toBeInTheDocument();
    expect(screen.queryByText("all green")).not.toBeInTheDocument();
    const openButton = screen.getByRole("button", { name: "Open npm test details" });
    expect(openButton).toHaveAttribute("aria-haspopup", "dialog");

    await userEvent.click(openButton);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("all green")).toBeInTheDocument();
  });

  it("uses the bash command and prefixes path-only read/write/edit titles", () => {
    const message: MessageBundle = {
      info: { id: "pim_tool_rows", role: "assistant", time: Date.parse("2026-01-01T00:00:06Z") },
      parts: [
        { id: "pim_tool_rows:bash", type: "tool", tool: "bash", state: { status: "completed", title: "Run tests", input: { command: "npm test" }, output: "ok" } },
        { id: "pim_tool_rows:text_1", type: "text", text: "First" },
        { id: "pim_tool_rows:read", type: "tool", tool: "read", state: { status: "completed", title: "src/a.ts", input: { path: "src/a.ts" }, output: "a" } },
        { id: "pim_tool_rows:text_2", type: "text", text: "Second" },
        { id: "pim_tool_rows:write", type: "tool", tool: "write", state: { status: "completed", title: "src/b.ts", input: { path: "src/b.ts" } } },
        { id: "pim_tool_rows:text_3", type: "text", text: "Third" },
        { id: "pim_tool_rows:edit", type: "tool", tool: "edit", state: { status: "completed", title: "src/c.ts", input: { path: "src/c.ts" } } },
      ],
    };
    render(<ThinkingView message={message} />);

    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.queryByText("Run tests")).not.toBeInTheDocument();
    expect(screen.getByText("Read src/a.ts")).toBeInTheDocument();
    expect(screen.getByText("Write src/b.ts")).toBeInTheDocument();
    expect(screen.getByText("Edit src/c.ts")).toBeInTheDocument();
    expect(screen.queryByText("read")).not.toBeInTheDocument();
    expect(screen.queryByText("write")).not.toBeInTheDocument();
    expect(screen.queryByText("edit")).not.toBeInTheDocument();
  });

  it("navigates to the tool detail page on mobile", async () => {
    mockConsoleState.mobile = true;
    render(<ThinkingView message={toolMessage} />);

    await userEvent.click(screen.getByRole("button", { name: "Open npm test details" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/devices/dev_1/projects/proj_1/sessions/ses_1/tools/pim_tool/${encodeURIComponent("pim_tool:bash")}`,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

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
    expect(screen.getByText("complete")).toBeInTheDocument();
    expect(screen.queryByText("Thinking complete")).not.toBeInTheDocument();
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("Read src/a.ts")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Open thinking details" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Inspect the cache before the answer.")).toBeInTheDocument();
  });

  it("opens a tool row from an expanded batch in a dialog", async () => {
    render(<ThinkingView message={thinkingWithTools} />);
    await userEvent.click(screen.getByRole("button", { name: "Expand 2 tool calls + 1 thinking" }));
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Expand npm test" })).not.toBeInTheDocument();
    expect(screen.queryByText("all green")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Open npm test details" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("all green")).toBeInTheDocument();
  });

  it("collapses an expanded batch from the floating button", async () => {
    render(<ThinkingView message={thinkingWithTools} />);
    await userEvent.click(screen.getByRole("button", { name: "Expand 2 tool calls + 1 thinking" }));
    expect(screen.getByText("npm test")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Collapse 2 tool calls + 1 thinking list" }));
    expect(screen.queryByText("npm test")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand 2 tool calls + 1 thinking" })).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a streaming thinking row inside the collapsed batch", async () => {
    const streamingMessage: MessageBundle = {
      info: { id: "pim_stream_tools", role: "assistant", time: Date.parse("2026-01-01T00:00:03Z") },
      parts: [
        { id: "pim_stream_tools:bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "all green" } },
        { id: "pim_stream_tools:reasoning", type: "reasoning", text: "Inspect the cache before the answer." },
      ],
    };
    render(<ThinkingView message={streamingMessage} streamingMessageId="pim_stream_tools" />);
    expect(screen.getByText("1 tool call + 1 thinking")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand 1 tool call + 1 thinking" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Inspect the cache before the answer.")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Expand 1 tool call + 1 thinking" }));
    expect(screen.getByText("live")).toBeInTheDocument();
    expect(screen.queryByText("Streaming thinking")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open thinking details" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Inspect the cache before the answer.")).toBeInTheDocument();
  });
});
