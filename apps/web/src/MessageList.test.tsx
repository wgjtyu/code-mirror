import { createRef } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { MessageBundle } from "./api";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { groupMessages, MessageFeed, MessageList, stabilizeMessageGroups } from "./MessageList";
import { piChatMessagesToBundles } from "./piEvent";
import { messageGroupSegments } from "./messageRendering";
import { ConsoleProvider, type ConsoleContextValue } from "./ConsoleContext";
import { MemoryRouter } from "react-router";

const emptyConsoleContext = {
  error: "",
  isMobileConsole: false,
  consoleLayoutProps: {},
  headerProps: {},
  inboxProps: {},
  sharedProps: {},
  notificationProps: {},
  registerSubAgentMessageListener: () => () => undefined,
  selectedDeviceId: "dev_1",
  selectedProjectId: "proj_1",
  activeDirectory: "/tmp/workspace",
} as unknown as ConsoleContextValue;

describe("MessageList", () => {
    it("shows an explicit history boundary inside the message viewport", () => {
        const viewportRef = createRef<HTMLDivElement>();
        render(<MantineProvider><MessageList loading={false} messages={[{ info: { id: "pim_1" }, parts: [] }]}
            historyNotice="Pi history snapshot" viewportRef={viewportRef} renderBlocks={() => [{ messageId: "pim_1", node: <span key="text">Message</span> }]} /></MantineProvider>);
        expect(within(viewportRef.current!).getByText("Pi history snapshot")).toBeInTheDocument();
    });

    it.each([false, true])("renders Pi turns like OpenCode and preserves last-message actions (ends in tool: %s)", (endsInTool) => {
        const createdAt = "2026-01-01T00:00:00Z";
        const messages = piChatMessagesToBundles([
            { id: "pim_user", role: "user", text: "Request", createdAt },
            { id: "pim_step", role: "assistant", tools: [{ id: "pit_1", name: "read", input: { path: "src/app.ts" }, status: "completed" }], createdAt },
            { id: "pim_answer", role: "assistant", text: "Final answer", createdAt },
            ...(endsInTool ? [{ id: "pim_last", role: "assistant" as const, tools: [{ id: "pit_2", name: "bash" as const, input: {}, status: "completed" as const }], createdAt }] : []),
        ]);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        const onPrintMessage = vi.fn();
        const { container } = render(
            <MantineProvider>
                <MessageFeed loading={false} messages={messages} onPrintMessage={onPrintMessage}
                    canPrintMessage={(message) => message.parts.some((part) => part.type === "text")}
                    renderBlocks={(messages) => messages.flatMap((message) => message.parts.map((part) => ({
                        messageId: message.info.id,
                        node: (
                            <div key={String(part.id)} className={part.type === "text" ? "markdown-content" : "tool-card"}>
                                {part.type === "text" ? String(part.text) : "Tool step"}
                            </div>
                        ),
                    })))}
                />
            </MantineProvider>,
        );
        expect(container.querySelectorAll(".message-card")).toHaveLength(2);
        expect([...container.querySelectorAll("[data-group-message-id]")].map((node) => node.getAttribute("data-group-message-id"))).toEqual(messages.map((message) => message.info.id));
        const assistantCard = within(container.querySelector<HTMLElement>(".role-assistant")!);
        if (endsInTool) {
            expect(assistantCard.queryByRole("button", { name: "Copy markdown" })).not.toBeInTheDocument();
            expect(assistantCard.queryByRole("button", { name: "Print markdown" })).not.toBeInTheDocument();
        } else {
            fireEvent.click(assistantCard.getByRole("button", { name: "Copy markdown" }));
            expect(writeText).toHaveBeenCalledWith("Final answer");
            fireEvent.click(assistantCard.getByRole("button", { name: "Print markdown" }));
            expect(onPrintMessage).toHaveBeenCalledWith(messages[2], "Final answer");
        }
    });

  it("treats null messages as empty", () => {
    render(
      <MantineProvider>
        <MessageList loading={false} messages={null as never} viewportRef={createRef<HTMLDivElement>()} renderBlocks={() => []} />
      </MantineProvider>,
    );

    expect(screen.getByText("No messages in this view")).toBeInTheDocument();
  });

  it("loads older messages when scrolled near the top", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const onLoadOlderMessages = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          hasOlderMessages
          olderMessagesLoading={false}
          onLoadOlderMessages={onLoadOlderMessages}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    expect(viewportRef.current).toBeTruthy();
    Object.defineProperty(viewportRef.current, "scrollTop", { configurable: true, value: 40 });
    fireEvent.scroll(viewportRef.current!);

    expect(onLoadOlderMessages).toHaveBeenCalledTimes(1);
  });

  it("does not auto-load older messages while already loading", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const onLoadOlderMessages = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          hasOlderMessages
          olderMessagesLoading
          onLoadOlderMessages={onLoadOlderMessages}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    Object.defineProperty(viewportRef.current, "scrollTop", { configurable: true, value: 40 });
    fireEvent.scroll(viewportRef.current!);

    expect(onLoadOlderMessages).not.toHaveBeenCalled();
  });

  it("does not auto-load older messages when disabled", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const onLoadOlderMessages = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          autoLoadOlderDisabled
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          hasOlderMessages
          olderMessagesLoading={false}
          onLoadOlderMessages={onLoadOlderMessages}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    Object.defineProperty(viewportRef.current, "scrollTop", { configurable: true, value: 40 });
    fireEvent.scroll(viewportRef.current!);

    expect(onLoadOlderMessages).not.toHaveBeenCalled();
  });

  it("notifies when the message viewport is scrolled", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const onViewportScroll = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          onViewportScroll={onViewportScroll}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    fireEvent.scroll(viewportRef.current!);

    expect(onViewportScroll).toHaveBeenCalledTimes(1);
  });

  it("shows message timestamps as yy-MM-dd HH:mm", () => {
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[
            { info: { id: "msg_1", role: "assistant", time: new Date(2026, 6, 9, 18, 23).getTime() }, parts: [{ type: "text", text: "Timed" }] },
            { info: { id: "msg_user", role: "user" }, parts: [{ type: "text", text: "Ask" }] },
            { info: { id: "msg_3", role: "assistant", time: { created: new Date(2026, 6, 8, 9, 5).getTime() } as never }, parts: [{ type: "text", text: "Timed object" }] },
            { info: { id: "msg_2", role: "user" }, parts: [{ type: "text", text: "Untimed" }] },
          ]}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={(messages) => messages.flatMap((message) => [{ messageId: message.info.id, node: <span key="text">{message.parts[0]?.text as string}</span> }])}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("26-07-09 18:23")).toBeInTheDocument();
    expect(screen.getByText("26-07-08 09:05")).toBeInTheDocument();
    expect(screen.queryByText("Invalid Date")).not.toBeInTheDocument();
  });

  it("copies markdown source from text parts", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "# Title\n\n**Bold**" }] }]}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={() => [{ messageId: "msg_1", node: <div key="text" className="markdown-content"><h1>Title</h1><strong>Bold</strong></div> }]}
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy markdown" }));

    expect(writeText).toHaveBeenCalledWith("# Title\n\n**Bold**");
  });

  it("prints markdown content from the bottom action button", () => {
    const onPrintMessage = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Printable" }] }]}
          onPrintMessage={onPrintMessage}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={() => [{ messageId: "msg_1", node: <div key="text" className="markdown-content"><p>Printable</p></div> }]}
        />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Print markdown" }));

    expect(onPrintMessage).toHaveBeenCalledWith(expect.objectContaining({ info: expect.objectContaining({ id: "msg_1" }) }), "<p>Printable</p>");
  });

  it("groups assistant messages by parentID and copies the last message markdown", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[
            { info: { id: "user_1", role: "user" }, parts: [{ type: "text", text: "Ask" }] },
            { info: { id: "assistant_1", parentID: "user_1", role: "assistant" }, parts: [{ type: "text", text: "First" }] },
            { info: { id: "assistant_2", parentID: "user_1", role: "assistant" }, parts: [{ type: "text", text: "Last" }] },
          ]}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={(messages) => messages.flatMap((message) => [{ messageId: message.info.id, node: <div key={message.info.id} className="markdown-content"><p>{message.parts[0]?.text as string}</p></div> }])}
        />
      </MantineProvider>,
    );

    expect(document.querySelectorAll(".message-card")).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: "Copy markdown" }).at(-1)!);

    expect(writeText).toHaveBeenCalledWith("Last");
  });

  it("keeps canonical input order and gives non-contiguous assistant groups unique React keys", () => {
    const messages = [
      { info: { id: "assistant_1", parentID: "user_1", role: "assistant", createdTime: 1 }, parts: [{ type: "text", text: "First" }] },
      { info: { id: "user_2", role: "user", createdTime: 2 }, parts: [{ type: "text", text: "Middle" }] },
      { info: { id: "assistant_2", parentID: "user_1", role: "assistant", createdTime: 3 }, parts: [{ type: "text", text: "Last" }] },
    ];
    const groups = groupMessages(messages);

    expect(groups.map((group) => group.messages[0]?.info.id)).toEqual(["assistant_1", "user_2", "assistant_2"]);
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);

    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={messages}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={(messages) => messages.flatMap((message) => [{ messageId: message.info.id, node: <span key="text">{message.parts[0]?.text as string}</span> }])}
        />
      </MantineProvider>,
    );

    expect(Array.from(document.querySelectorAll(".message-card"), (card) => card.getAttribute("data-message-id")))
      .toEqual(["assistant_1", "user_2", "assistant_2"]);
  });

  it("passes canonical part order to rendering for main and subagent feeds", () => {
    const renderedPartIDs: unknown[][] = [];
    render(
      <MantineProvider>
        <MessageFeed
          loading={false}
          messages={[{ info: { id: "m1" }, parts: [{ id: "p2" }, { text: "provisional" }, { id: "p1" }] }]}
          renderBlocks={(messages) => {
            renderedPartIDs.push(messages.map((message) => message.parts.map((part) => part.id || part.text)));
            return [{ messageId: "m1", node: <span key="parts">parts</span> }];
          }}
        />
      </MantineProvider>,
    );

    expect(renderedPartIDs).toEqual([[["p1", "p2", "provisional"]]]);
  });

  it("collapses tool calls from consecutive assistant messages into one batch", () => {
    const createdAt = "2026-01-01T00:00:00Z";
    const messages = piChatMessagesToBundles([
      { id: "pim_user", role: "user", text: "Please check the build.", createdAt },
      { id: "pim_step1", role: "assistant", tools: [{ id: "pit_1", name: "read", input: { path: "src/a.ts" }, status: "completed" }], createdAt },
      { id: "pim_step2", role: "assistant", tools: [{ id: "pit_2", name: "bash", input: { command: "npm test" }, status: "completed" }], createdAt },
      { id: "pim_step3", role: "assistant", tools: [{ id: "pit_3", name: "grep", input: { pattern: "useEffect", path: "src" }, status: "completed" }], createdAt },
      { id: "pim_answer", role: "assistant", text: "Build looks good.", createdAt },
    ]);
    render(
      <MemoryRouter>
        <MantineProvider>
          <ConsoleProvider value={emptyConsoleContext}>
            <MessageFeed
              loading={false}
              messages={messages}
              renderBlocks={(groupMessages) => messageGroupSegments(groupMessages, "dev_1", "proj_1", "/tmp/workspace", true, () => () => undefined, "ses_1")}
            />
          </ConsoleProvider>
        </MantineProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("3 tool calls")).toBeInTheDocument();
    expect(screen.getByText("read \u00d71 \u00b7 bash \u00d71 \u00b7 grep \u00d71")).toBeInTheDocument();
    expect(screen.getByText("Build looks good.")).toBeInTheDocument();
  });

  it("collapses tool calls that pi compaction left without a parent user message", () => {
    const createdAt = "2026-01-01T00:00:00Z";
    // After pi compaction the session state starts with assistant messages: the
    // parent user message is gone, so no parentID exists to group them.
    const messages = piChatMessagesToBundles([
      { id: "pim_step1", role: "assistant", tools: [{ id: "pit_1", name: "read", input: { path: "src/a.ts" }, status: "completed" }], createdAt },
      { id: "pim_step2", role: "assistant", tools: [{ id: "pit_2", name: "bash", input: { command: "npm test" }, status: "completed" }], createdAt },
      { id: "pim_step3", role: "assistant", tools: [{ id: "pit_3", name: "grep", input: { pattern: "useEffect", path: "src" }, status: "completed" }], createdAt },
      { id: "pim_answer", role: "assistant", text: "Build looks good.", createdAt },
    ]);
    expect(groupMessages(messages)).toHaveLength(1);

    render(
      <MemoryRouter>
        <MantineProvider>
          <ConsoleProvider value={emptyConsoleContext}>
            <MessageFeed
              loading={false}
              messages={messages}
              renderBlocks={(groupMessages) => messageGroupSegments(groupMessages, "dev_1", "proj_1", "/tmp/workspace", true, () => () => undefined, "ses_1")}
            />
          </ConsoleProvider>
        </MantineProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("3 tool calls")).toBeInTheDocument();
    expect(screen.getByText("read \u00d71 \u00b7 bash \u00d71 \u00b7 grep \u00d71")).toBeInTheDocument();
    expect(screen.getByText("Build looks good.")).toBeInTheDocument();
  });

  it("prints only the last message in an assistant parentID group", () => {
    const onPrintMessage = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[
            { info: { id: "assistant_1", parentID: "user_1", role: "assistant" }, parts: [{ type: "text", text: "First" }] },
            { info: { id: "assistant_2", parentID: "user_1", role: "assistant" }, parts: [{ type: "text", text: "Last" }] },
          ]}
          onPrintMessage={onPrintMessage}
          viewportRef={createRef<HTMLDivElement>()}
          renderBlocks={(messages) => messages.flatMap((message) => [{ messageId: message.info.id, node: <div key={message.info.id} className="markdown-content"><p>{message.parts[0]?.text as string}</p></div> }])}
        />
      </MantineProvider>,
    );

    expect(document.querySelectorAll(".message-card")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Print markdown" }));

    expect(onPrintMessage).toHaveBeenCalledWith(expect.objectContaining({ info: expect.objectContaining({ id: "assistant_2" }) }), "<p>Last</p>");
  });

  it("shows a scroll-to-bottom button when the viewport is away from the bottom", () => {
    const viewportRef = createRef<HTMLDivElement>();
    const onScrollToBottom = vi.fn();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          onScrollToBottom={onScrollToBottom}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    Object.defineProperties(viewportRef.current!, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 1000 },
      scrollTop: { configurable: true, value: 100 },
    });
    fireEvent.scroll(viewportRef.current!);

    const button = screen.getByRole("button", { name: "Scroll to bottom" });
    fireEvent.click(button);

    expect(onScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it("hides the scroll-to-bottom button when the viewport is near the bottom", () => {
    const viewportRef = createRef<HTMLDivElement>();
    render(
      <MantineProvider>
        <MessageList
          loading={false}
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          onScrollToBottom={vi.fn()}
          viewportRef={viewportRef}
          renderBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
        />
      </MantineProvider>,
    );

    Object.defineProperties(viewportRef.current!, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 1000 },
      scrollTop: { configurable: true, value: 900 },
    });
    fireEvent.scroll(viewportRef.current!);

    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).not.toBeInTheDocument();
  });

  it("re-renders only the group whose message changed", () => {
    const renderedMessageIDs: string[] = [];
    const renderBlocks = (messages: MessageBundle[]) => {
      for (const message of messages) renderedMessageIDs.push(message.info.id);
      return messages.map((message) => ({ messageId: message.info.id, node: <span key="text">{message.info.id}</span> }));
    };
    const messages: MessageBundle[] = [
      { info: { id: "m1", createdTime: 1, role: "user" }, parts: [{ id: "p1", type: "text", text: "one" }] },
      { info: { id: "m2", createdTime: 2, role: "user" }, parts: [{ id: "p2", type: "text", text: "two" }] },
      { info: { id: "m3", createdTime: 3, role: "user" }, parts: [{ id: "p3", type: "text", text: "three" }] },
    ];
    const { rerender } = render(<MantineProvider><MessageFeed loading={false} messages={messages} renderBlocks={renderBlocks} /></MantineProvider>);
    expect(renderedMessageIDs).toEqual(["m1", "m2", "m3"]);

    renderedMessageIDs.length = 0;
    const streamed = messages.map((message) => message.info.id === "m3"
      ? { ...message, parts: [...message.parts, { id: "p4", type: "text", text: "more" }] }
      : message);
    rerender(<MantineProvider><MessageFeed loading={false} messages={streamed} renderBlocks={renderBlocks} /></MantineProvider>);

    expect(renderedMessageIDs).toEqual(["m3"]);
  });

  it("keeps message cards while the block renderer identity changes", () => {
    const renderedMessageIDs: string[] = [];
    const messages: MessageBundle[] = [
      { info: { id: "m1", createdTime: 1, role: "user" }, parts: [{ id: "p1", type: "text", text: "one" }] },
    ];
    const renderFeed = (suffix: string) => (
      <MantineProvider>
        <MessageFeed
          loading={false}
          messages={messages}
          renderBlocks={(messages) => {
            renderedMessageIDs.push(`${messages[0]?.info.id}:${suffix}`);
            return [{ messageId: "m1", node: <span key="text">{messages[0]?.info.id}</span> }];
          }}
        />
      </MantineProvider>
    );
    const { rerender } = render(renderFeed("first"));
    expect(renderedMessageIDs).toEqual(["m1:first"]);

    renderedMessageIDs.length = 0;
    rerender(renderFeed("second"));

    expect(renderedMessageIDs).toEqual([]);
  });

  it("re-renders message cards when the render context key changes", () => {
    const renderedContextKeys: string[] = [];
    const messages: MessageBundle[] = [
      { info: { id: "m1", createdTime: 1, role: "user" }, parts: [{ id: "p1", type: "text", text: "one" }] },
    ];
    const renderFeed = (renderContextKey: string) => (
      <MantineProvider>
        <MessageFeed
          loading={false}
          messages={messages}
          renderBlocks={(messages) => {
            renderedContextKeys.push(renderContextKey);
            return [{ messageId: "m1", node: <span key="text">{messages[0]?.info.id}</span> }];
          }}
          renderContextKey={renderContextKey}
        />
      </MantineProvider>
    );
    const { rerender } = render(renderFeed("dev_1"));
    expect(renderedContextKeys).toEqual(["dev_1"]);

    renderedContextKeys.length = 0;
    rerender(renderFeed("dev_2"));

    expect(renderedContextKeys).toEqual(["dev_2"]);
  });

  it("reuses unchanged groups when only one message is replaced", () => {
    const first = { info: { id: "m1", createdTime: 1, role: "user" }, parts: [] };
    const second = { info: { id: "m2", createdTime: 2, role: "user" }, parts: [] };
    const previous = groupMessages([first, second]);
    const replacement = { ...second, parts: [{ id: "p1", type: "text", text: "new" }] };

    const stable = stabilizeMessageGroups(previous, groupMessages([first, replacement]));

    expect(stable).not.toBe(previous);
    expect(stable[0]).toBe(previous[0]);
    expect(stable[1]).not.toBe(previous[1]);
    expect(stabilizeMessageGroups(previous, groupMessages([first, second]))).toBe(previous);
  });

  it("renders default empty state copy when used directly via MessageFeed", () => {
    render(
      <MantineProvider>
        <MessageFeed loading={false} messages={[]} renderBlocks={() => []} />
      </MantineProvider>,
    );

    expect(screen.getByText("No messages in this view")).toBeInTheDocument();
    expect(screen.getByText("Select a session to load its latest messages.")).toBeInTheDocument();
  });

  it("renders custom loading and empty copy via MessageFeed props", () => {
    const { rerender } = render(
      <MantineProvider>
        <MessageFeed
          loading
          emptyDescription="No data yet"
          emptyTitle="Empty title"
          loadingLabel="Please wait..."
          messages={[]}
          renderBlocks={() => []}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Please wait...")).toBeInTheDocument();
    expect(screen.queryByText("No data yet")).not.toBeInTheDocument();

    rerender(
      <MantineProvider>
        <MessageFeed
          loading={false}
          emptyDescription="No data yet"
          emptyTitle="Empty title"
          loadingLabel="Please wait..."
          messages={[]}
          renderBlocks={() => []}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Empty title")).toBeInTheDocument();
    expect(screen.getByText("No data yet")).toBeInTheDocument();
  });

});
