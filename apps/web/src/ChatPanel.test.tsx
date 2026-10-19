import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { ChatPanel } from "./ChatPanel";
import { ContextUsageBadge } from "./contextUsage";

describe("ChatPanel", () => {
  it("shows message refresh progress below the header", () => {
    render(
      <MantineProvider>
        <ChatPanel
          busy={false}
          canPrintMessage={() => true}
          attachmentsDisabled={false}
          contextUsage={null}
          currentSessionPermissionCount={0}
          currentSessionQuestionCount={0}
          deviceId="dev_1"
          disabled={false}
          eventState="live"
          handlePromptKeyDown={vi.fn()}
          messageBlocks={() => [{ messageId: "msg_1", node: <span key="text">Hello</span> }]}
          messageViewport={createRef<HTMLDivElement>()}
          hasOlderMessages={false}
          messagesLoading
          messagesRefreshing
          messages={[{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "Hello" }] }]}
          models={[]}
          modelSelectDisabled
          olderMessagesLoading={false}
          onAgentChange={vi.fn()}
          onAttachmentsChange={vi.fn()}
          onLoadOlderMessages={vi.fn()}
          onModelChange={vi.fn()}
          onPrintMessage={vi.fn()}
          onPromptChange={vi.fn()}
          onScrollMessagesToEnd={vi.fn()}
          onStopSession={vi.fn()}
          onSubmit={vi.fn()}
          projectId="proj_1"
          prompt=""
          promptAttachments={[]}
          promptAgent="build"
          promptInputRef={createRef<HTMLTextAreaElement>()}
          readOnlyNotice=""
          selectedSession={{ id: "ses_1", title: "Session" }}
          selectedModelKey=""
          sendShortcut="shift-enter"
          sendShortcutLabel={() => "Shift Enter"}
          sessionStatus="unknown"
          sessionStatusDetail={{ type: "unknown" }}
          stopSessionBusy={false}
          stopSessionDisabled={false}
        />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Refreshing messages")).toBeInTheDocument();
    expect(screen.getByText("Session")).toBeInTheDocument();
    expect(screen.getByText("Loading messages...")).toBeInTheDocument();
  });

  it("shows todo progress popup in the header", async () => {
    render(
      <MantineProvider>
        <ChatPanel
          busy={false}
          canPrintMessage={() => true}
          attachmentsDisabled={false}
          contextUsage={null}
          currentSessionPermissionCount={0}
          currentSessionQuestionCount={0}
          deviceId="dev_1"
          disabled={false}
          eventState="live"
          handlePromptKeyDown={vi.fn()}
          messageBlocks={() => []}
          messageViewport={createRef<HTMLDivElement>()}
          hasOlderMessages={false}
          messagesLoading={false}
          messages={[]}
          models={[]}
          modelSelectDisabled
          olderMessagesLoading={false}
          onAgentChange={vi.fn()}
          onAttachmentsChange={vi.fn()}
          onLoadOlderMessages={vi.fn()}
          onModelChange={vi.fn()}
          onPrintMessage={vi.fn()}
          onPromptChange={vi.fn()}
          onScrollMessagesToEnd={vi.fn()}
          onStopSession={vi.fn()}
          onSubmit={vi.fn()}
          projectId="proj_1"
          prompt=""
          promptAttachments={[]}
          promptAgent="build"
          promptInputRef={createRef<HTMLTextAreaElement>()}
          readOnlyNotice=""
          selectedSession={{ id: "ses_1", title: "Session" }}
          selectedModelKey=""
          sendShortcut="shift-enter"
          sendShortcutLabel={() => "Shift Enter"}
          sessionStatus="unknown"
          sessionStatusDetail={{ type: "unknown" }}
          stopSessionBusy={false}
          stopSessionDisabled={false}
          todos={[
            { id: "todo_1", content: "First task", status: "completed", priority: "high" },
            { id: "todo_2", content: "Second task", status: "in_progress", priority: "medium" },
          ]}
        />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Todo progress 1/2")).toBeInTheDocument();
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Todo progress 1/2"));
    expect(await screen.findByText("First task")).toBeInTheDocument();
    expect(screen.getByText("Second task")).toBeInTheDocument();
  });

  it("marks active todos interrupted when the session ended with an error", async () => {
    render(
      <MantineProvider>
        <ChatPanel
          busy={false}
          canPrintMessage={() => true}
          attachmentsDisabled={false}
          contextUsage={null}
          currentSessionPermissionCount={0}
          currentSessionQuestionCount={0}
          deviceId="dev_1"
          disabled={false}
          eventState="live"
          handlePromptKeyDown={vi.fn()}
          messageBlocks={() => []}
          messageViewport={createRef<HTMLDivElement>()}
          hasOlderMessages={false}
          messagesLoading={false}
          messages={[]}
          models={[]}
          modelSelectDisabled
          olderMessagesLoading={false}
          onAgentChange={vi.fn()}
          onAttachmentsChange={vi.fn()}
          onLoadOlderMessages={vi.fn()}
          onModelChange={vi.fn()}
          onPrintMessage={vi.fn()}
          onPromptChange={vi.fn()}
          onScrollMessagesToEnd={vi.fn()}
          onStopSession={vi.fn()}
          onSubmit={vi.fn()}
          projectId="proj_1"
          prompt=""
          promptAttachments={[]}
          promptAgent="build"
          promptInputRef={createRef<HTMLTextAreaElement>()}
          readOnlyNotice=""
          selectedSession={{ id: "ses_1", title: "Session" }}
          selectedModelKey=""
          sendShortcut="shift-enter"
          sendShortcutLabel={() => "Shift Enter"}
          sessionStatus="idle"
          sessionStatusDetail={{ type: "idle" }}
          sessionTerminalError
          stopSessionBusy={false}
          stopSessionDisabled={false}
          todos={[{ id: "todo_1", content: "Run final build", status: "in_progress", priority: "medium" }]}
        />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Error")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Todo progress 0/1"));
    expect(await screen.findAllByText("interrupted")).toHaveLength(2);
    expect(screen.getByText("Run final build")).toBeInTheDocument();
  });
});

describe("ChatPanel delete action", () => {
  function renderPanel(overrides: {
    onDeleteSession?: () => void;
    deletePendingSessionIds?: Set<string>;
    sessionStatus?: string;
    stopSessionDisabled?: boolean;
    selectedSession?: { id: string; title: string };
    hasSelectedSession?: boolean;
    modelPickerInspectable?: boolean;
    models?: import("./api").ModelInfo[];
    modelSelectDisabled?: boolean;
    onModelPickerOpen?: () => void;
    selectedModelKey?: string;
    piTextOnly?: boolean;
    contextUsage?: import("./contextUsage").ContextUsage | null;
    piContextWindow?: number;
    messages?: import("./api").MessageBundle[];
    approvalHistory?: import("./store").InboxHistoryItem[];
    isMobileConsole?: boolean;
  } = {}) {
    const hasSelectedSession = overrides.hasSelectedSession ?? true;
    const selectedSession = hasSelectedSession
      ? (overrides.selectedSession ?? { id: "ses_1", title: "Session" })
      : undefined;
    const onDeleteSession =
      overrides.onDeleteSession === undefined && !("onDeleteSession" in overrides)
        ? vi.fn()
        : overrides.onDeleteSession;
    return render(
      <MantineProvider>
        <ChatPanel
          busy={false}
          canPrintMessage={() => true}
          approvalHistory={overrides.approvalHistory}
          attachmentsDisabled={false}
          contextUsage={overrides.contextUsage ?? null}
          piContextWindow={overrides.piContextWindow}
          currentSessionPermissionCount={0}
          currentSessionQuestionCount={0}
          deviceId="dev_1"
          disabled={false}
          eventState="live"
          handlePromptKeyDown={vi.fn()}
          messageBlocks={() => []}
          messageViewport={createRef<HTMLDivElement>()}
          hasOlderMessages={false}
          messagesLoading={false}
          messagesRefreshing={false}
          messages={overrides.messages ?? []}
          models={overrides.models ?? []}
          modelPickerInspectable={overrides.modelPickerInspectable}
          piTextOnly={overrides.piTextOnly}
          modelSelectDisabled={overrides.modelSelectDisabled ?? false}
          olderMessagesLoading={false}
          onAgentChange={vi.fn()}
          onAttachmentsChange={vi.fn()}
          onLoadOlderMessages={vi.fn()}
          onModelChange={vi.fn()}
          onModelPickerOpen={overrides.onModelPickerOpen}
          onPrintMessage={vi.fn()}
          onPromptChange={vi.fn()}
          onScrollMessagesToEnd={vi.fn()}
          onStopSession={vi.fn()}
          onSubmit={vi.fn()}
          projectId="proj_1"
          prompt=""
          promptAttachments={[]}
          promptAgent="build"
          promptInputRef={createRef<HTMLTextAreaElement>()}
          readOnlyNotice=""
          selectedSession={selectedSession}
          selectedModelKey={overrides.selectedModelKey ?? ""}
          sendShortcut="shift-enter"
          sendShortcutLabel={() => "Shift Enter"}
          sessionStatus={overrides.sessionStatus ?? "idle"}
          sessionStatusDetail={{ type: "idle" }}
          sessionTerminalError={false}
          stopSessionBusy={false}
          stopSessionDisabled={overrides.stopSessionDisabled ?? false}
          todos={[]}
          isMobileConsole={overrides.isMobileConsole ?? false}
          onDeleteSession={onDeleteSession}
          deletePendingSessionIds={overrides.deletePendingSessionIds ?? new Set()}
        />
      </MantineProvider>,
    );
  }

  it("places approval history between idle status and delete session", async () => {
    renderPanel({
      approvalHistory: [{
        id: "permission_1",
        kind: "permission",
        item: {
          id: "per_1",
          deviceId: "dev_1",
          projectPath: "/workspace/project",
          sessionID: "ses_1",
          title: "Approve command",
          createdAt: 1,
        },
        response: "once",
        respondedAt: 2,
      }],
    });

    const status = screen.getByLabelText("Idle");
    const trigger = screen.getByRole("button", { name: "View session approval history" });
    const deleteSession = screen.getByRole("button", { name: "Delete session Session" });
    expect(trigger).toHaveTextContent("");
    expect(trigger.closest(".chat-status-icons")).toBe(status.closest(".chat-status-icons"));
    expect(status.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trigger.compareDocumentPosition(deleteSession) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog")).toHaveTextContent("Approve command");
  });

  it("moves loaded records and context usage next to the session title on desktop", () => {
    const { container } = renderPanel({});
    const titleGroup = container.querySelector(".chat-title-group");
    const headerActions = container.querySelector(".chat-header-actions");
    expect(titleGroup).toBeTruthy();
    expect(headerActions).toBeTruthy();
    const loaded = screen.getByLabelText("0 message records loaded");
    const context = screen.getByLabelText("Context unavailable");
    expect(titleGroup).toContainElement(loaded);
    expect(titleGroup).toContainElement(context);
    expect(headerActions).not.toContainElement(loaded);
    expect(headerActions).not.toContainElement(context);
  });

  it("keeps loaded records and context usage in the header actions on the mobile console", () => {
    const { container } = renderPanel({ isMobileConsole: true });
    const headerActions = container.querySelector(".chat-header-actions");
    expect(headerActions).toContainElement(screen.getByLabelText("0 message records loaded"));
    expect(headerActions).toContainElement(screen.getByLabelText("Context unavailable"));
  });

  it("keeps the session storage info button in the header actions on the mobile console", () => {
    const { container } = renderPanel({ isMobileConsole: true, piTextOnly: true });
    const headerActions = container.querySelector(".chat-header-actions");
    const titleGroup = container.querySelector(".chat-title-group");
    const button = screen.getByRole("button", { name: "Session storage information" });
    expect(headerActions).toContainElement(button);
    expect(titleGroup).not.toContainElement(button);
  });

  it("hides the delete button when no onDeleteSession handler is provided", () => {
    renderPanel({ onDeleteSession: undefined });
    expect(
      screen.queryByRole("button", { name: "Delete session Session" }),
    ).not.toBeInTheDocument();
  });

    it("shows the Pi model context window without inventing usage", async () => {
        renderPanel({
          piTextOnly: true,
          selectedModelKey: "anthropic/claude-sonnet",
          models: [{ key: "anthropic/claude-sonnet", providerID: "anthropic", modelID: "claude-sonnet", context: 200_000 }],
        });
        const context = screen.getByLabelText("Context Context window 200K tokens. Pi does not provide context usage");
        expect(context).toHaveTextContent("200K");
        expect(context).toHaveAttribute("tabindex", "0");
        fireEvent.focus(context);
        expect(await screen.findByText("Context window 200K tokens. Pi does not provide context usage")).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "Message prompt" })).toBeInTheDocument();
        const count = screen.getByLabelText("0 message records loaded");
        fireEvent.focus(count);
        expect(await screen.findByText(/Pi provides a bounded history snapshot/)).toBeInTheDocument();
        expect(screen.queryByText(/0% used/)).not.toBeInTheDocument();
    });

    it("shows Pi bridge context usage when the bridge reports it", async () => {
        renderPanel({
          piTextOnly: true,
          contextUsage: { used: 1234, limit: 200000, percent: 1 },
          piContextWindow: 200000,
        });
        const context = screen.getByLabelText(/1% used/);
        fireEvent.focus(context);
        expect(await screen.findByText(/^1,234 \/ 200K · 1% used$/)).toBeInTheDocument();
        expect(screen.queryByText(/Pi does not provide context usage/)).not.toBeInTheDocument();
    });

    it("shows the latest Pi token speed in the header", async () => {
        renderPanel({
          piTextOnly: true,
          messages: [
            { info: { id: "pim_1", role: "user" }, parts: [{ type: "text", text: "ask" }] },
            { info: { id: "pim_2", role: "assistant", outputTokens: 12_000, outputTokensPerSecond: 42.5 }, parts: [{ type: "text", text: "answer" }] },
          ],
        });
        const badge = screen.getByLabelText("Token speed 43 tokens per second");
        expect(badge).toHaveTextContent("43 tok/s");
        fireEvent.focus(badge);
        expect(await screen.findByText("12K output tokens · 42.5 tok/s")).toBeInTheDocument();
    });

    it("hides the Pi token speed badge without a measurement", () => {
        renderPanel({ piTextOnly: true, messages: [{ info: { id: "pim_1", role: "assistant" }, parts: [] }] });
        expect(screen.queryByLabelText(/Token speed/)).not.toBeInTheDocument();
    });

    it("does not show token speed for OpenCode sessions", () => {
        renderPanel({ messages: [{ info: { id: "msg_1", role: "assistant", outputTokensPerSecond: 40 }, parts: [] }] });
        expect(screen.queryByLabelText(/Token speed/)).not.toBeInTheDocument();
    });

    it("retains known OpenCode context usage", () => {
        render(<MantineProvider><ContextUsageBadge usage={{ used: 500, limit: 1000, percent: 50 }} /></MantineProvider>);
        expect(screen.getByLabelText(/50% used/)).toBeInTheDocument();
        expect(screen.queryByText("?")).not.toBeInTheDocument();
    });

  it("disables the delete button while the raw runtime is busy", () => {
    renderPanel({ sessionStatus: "busy" });
    const button = screen.getByRole("button", { name: "Delete session Session" });
    expect(button).toBeDisabled();
  });

  it("disables the delete button while the raw runtime is retry", () => {
    renderPanel({ sessionStatus: "retry" });
    const button = screen.getByRole("button", { name: "Delete session Session" });
    expect(button).toBeDisabled();
  });

  it("opens a read-only Pi catalog while model changes are disabled", async () => {
    renderPanel({
      modelPickerInspectable: true,
      modelSelectDisabled: true,
      models: [{ key: "anthropic/sonnet", providerID: "anthropic", modelID: "sonnet", name: "Sonnet" }],
      selectedModelKey: "anthropic/sonnet",
    });
    const trigger = screen.getByRole("button", { name: "Choose model" });
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger);
    expect(await screen.findByRole("button", { name: "Use selected model" })).toBeDisabled();
  });

  it("keeps an empty Pi catalog inspectable and refreshes it when opened", async () => {
    const onModelPickerOpen = vi.fn();
    renderPanel({
      modelPickerInspectable: true,
      modelSelectDisabled: true,
      models: [],
      onModelPickerOpen,
      piTextOnly: true,
    });

    const trigger = screen.getByRole("button", { name: "Choose model" });
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger);

    expect(onModelPickerOpen).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("No models found")).toBeInTheDocument();
  });

  it("keeps the disabled OpenCode model trigger behavior unchanged", () => {
    renderPanel({
      modelSelectDisabled: true,
      models: [{ key: "openai/gpt-5", providerID: "openai", modelID: "gpt-5" }],
    });
    expect(screen.getByRole("button", { name: "Choose model" })).toBeDisabled();
  });

  it("renders a loading spinner while the same session id is pending", () => {
    renderPanel({ deletePendingSessionIds: new Set(["ses_1"]) });
    const button = screen.getByRole("button", { name: "Delete session Session" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("data-loading");
  });

  it("invokes the delete handler with the selected session when clicked", () => {
    const onDeleteSession = vi.fn();
    renderPanel({ onDeleteSession });
    fireEvent.click(screen.getByRole("button", { name: "Delete session Session" }));
    expect(onDeleteSession).toHaveBeenCalledWith({ id: "ses_1", title: "Session" });
  });

  it("hides the delete button when no session is selected", () => {
    renderPanel({ hasSelectedSession: false });
    expect(
      screen.queryByRole("button", { name: /Delete session/ }),
    ).not.toBeInTheDocument();
  });

  it("hides the composer send button in the mobile console", () => {
    renderPanel({ isMobileConsole: true });
    expect(screen.queryByRole("button", { name: "Send prompt" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message prompt" })).toHaveAttribute("enterKeyHint", "send");
  });

  it("shows the session storage info button only for Pi sessions", () => {
    const view = renderPanel({ piTextOnly: true });
    expect(
      screen.getByRole("button", { name: "Session storage information" }),
    ).toBeInTheDocument();
    view.unmount();

    renderPanel({ piTextOnly: false });
    expect(
      screen.queryByRole("button", { name: "Session storage information" }),
    ).not.toBeInTheDocument();
  });
});
