import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboxSingleInteraction, NavbarInboxContent, NavbarInboxPopover, interactionSessionName } from "./NavbarInbox";
import type { InboxHistoryItem } from "./store";

describe("NavbarInboxPopover", () => {
  it("shows recent handled interactions as read-only history", async () => {
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={0}
          questions={[]}
          permissions={[]}
          inboxHistory={[
            {
              id: "permission:perm_1",
              kind: "permission",
              item: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", title: "Approve write", createdAt: 1 },
              response: "once",
              respondedAt: 2,
            },
            {
              id: "question:q_1",
              kind: "question",
              item: {
                id: "q_1",
                deviceId: "dev_1",
                projectPath: "/workspace/app",
                sessionID: "ses_1",
                questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "Alpha" }] }],
                createdAt: 1,
              },
              answers: [["A"]],
              respondedAt: 3,
            },
          ]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Inbox(0)" }));

    expect(await screen.findByText("Recent interactions")).toBeInTheDocument();
    expect(screen.getByText("Allowed once")).toBeInTheDocument();
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit answer" })).not.toBeInTheDocument();
  });

  it("accepts custom text input without crashing and includes it in onRespondQuestion", async () => {
    const onRespondQuestion = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={1}
          questions={[
            {
              id: "q_custom_1",
              deviceId: "dev_1",
              projectPath: "/workspace/app",
              sessionID: "ses_1",
              questions: [
                {
                  question: "Enter something",
                  header: "Custom",
                  options: [{ label: "OptionA", description: "Alpha" }],
                  custom: true,
                },
              ],
              createdAt: 1,
            },
          ]}
          permissions={[]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={onRespondQuestion}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Inbox(1)" }));

    const customInput = await screen.findByLabelText("Custom answer");
    await userEvent.type(customInput, "my custom text");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Submit answer", hidden: true })).not.toBeDisabled();
    });

    await userEvent.click(screen.getByRole("button", { name: "Submit answer", hidden: true }));

    expect(onRespondQuestion).toHaveBeenCalledTimes(1);
    expect(onRespondQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ id: "q_custom_1" }),
      [["my custom text"]],
    );
  });

  it("closes the dropdown when a pending approval opens the review dialog", async () => {
    const onOpenInteraction = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={1}
          questions={[]}
          permissions={[{
            id: "perm_1",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_1",
            title: "Approve write",
            createdAt: 1,
          }]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onOpenInteraction={onOpenInteraction}
        />
      </MantineProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Inbox(1)" });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    // popover 下拉在 jsdom 中可能被标记为 hidden，仍可用 hidden 查询触发点击。
    await userEvent.click(await screen.findByRole("button", { name: "Review request", hidden: true }));
    expect(onOpenInteraction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  });

  it("closes the dropdown when a history entry opens the review dialog", async () => {
    const onOpenHistory = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={0}
          questions={[]}
          permissions={[]}
          inboxHistory={[{
            id: "permission:perm_1",
            kind: "permission",
            item: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", title: "Approve write", createdAt: 1 },
            response: "once",
            respondedAt: 2,
          }]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onOpenHistory={onOpenHistory}
        />
      </MantineProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Inbox(0)" });
    await userEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    await userEvent.click(await screen.findByText("Approve write"));
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  });
});

describe("Pi approval presentation", () => {
  const approval = {
    id: "pia_1",
    deviceId: "dev_1",
    projectPath: "pi-project:pip_1",
    sessionId: "pis_1",
    tool: "bash" as const,
    command: "printf private-command",
    reviewerFeedback: "The command purpose is ambiguous; verify it before continuing.",
    createdAt: "2026-08-21T09:00:00Z",
    expiresAt: "2026-08-21T09:05:00Z",
  };

  it("omits external command details and controls from the read-only Inbox list", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          count={1}
          questions={[]}
          permissions={[]}
          piApprovals={[approval]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onRespondPiApproval={vi.fn()}
          canRespondPiApproval={() => false}
        />
      </MantineProvider>,
    );
    expect(screen.getByText("Pi requests tool approval")).toBeInTheDocument();
    expect(screen.queryByText(approval.command)).not.toBeInTheDocument();
    expect(screen.queryByText(approval.reviewerFeedback)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review request" })).not.toBeInTheDocument();
  });

  it("falls back to sessionTitles for the Pi approval session name when the index has no entry", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          count={1}
          questions={[]}
          permissions={[]}
          piApprovals={[approval]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          sessionTitles={{ "dev_1:pis_1": "Refactor login flow" }}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onRespondPiApproval={vi.fn()}
          canRespondPiApproval={() => false}
        />
      </MantineProvider>,
    );
    expect(screen.getByText("Refactor login flow")).toBeInTheDocument();
    expect(screen.queryByText("pis_1")).not.toBeInTheDocument();
  });

  it("shows exact details only in the active card and maps shortcut 2 to session", () => {
    const onRespond = vi.fn();
    render(
      <MantineProvider>
        <InboxSingleInteraction
          question={null}
          permission={null}
          piApproval={approval}
          answeringQuestionId=""
          approvingPermissionAction={null}
          approvingPiApprovalAction={null}
          projectResources={[]}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onRespondPiApproval={onRespond}
        />
      </MantineProvider>,
    );
    expect(screen.getByText(approval.command)).toBeInTheDocument();
    expect(screen.getByText("LLM reviewer requested your decision")).toBeInTheDocument();
    expect(screen.getByText(approval.reviewerFeedback)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow for session" })).toHaveAttribute("aria-keyshortcuts", "2");
    fireEvent.keyDown(window, { key: "2" });
    expect(onRespond).toHaveBeenCalledWith(approval, "session");
  });
});

describe("NavbarInboxContent calendar time", () => {
  afterEach(() => vi.useRealTimers());

  const reference = new Date(2026, 6, 15, 12, 0, 0).getTime();
  const earlierSameYear = new Date(2026, 0, 2, 18, 23, 0).getTime();
  const priorYear = new Date(2025, 11, 28, 18, 23, 0).getTime();
  const today = new Date(2026, 6, 15, 9, 8, 0).getTime();

  it("renders history timestamps using the calendar progression (earlier same year and prior year)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(reference);
    render(
      <MantineProvider>
        <NavbarInboxContent
          count={0}
          questions={[]}
          permissions={[]}
          inboxHistory={[
            {
              id: "permission:perm_hist",
              kind: "permission",
              item: { id: "perm_hist", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", title: "Approve write", createdAt: 1 },
              response: "once",
              respondedAt: earlierSameYear,
            },
            {
              id: "question:q_hist",
              kind: "question",
              item: {
                id: "q_hist",
                deviceId: "dev_1",
                projectPath: "/workspace/app",
                sessionID: "ses_1",
                questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "Alpha" }] }],
                createdAt: 1,
              },
              answers: [["A"]],
              respondedAt: priorYear,
            },
          ]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("01-02 18:23")).toBeInTheDocument();
    expect(screen.getByText("2025-12-28 18:23")).toBeInTheDocument();
  });

  it("renders pending question and permission timestamps using the calendar progression", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(reference);
    render(
      <MantineProvider>
        <NavbarInboxContent
          count={2}
          questions={[{
            id: "q_active",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_active",
            questions: [{ question: "Answer me", header: "Active", options: [{ label: "Yes", description: "" }] }],
            createdAt: today,
          }]}
          permissions={[{
            id: "perm_active",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_active",
            title: "Approve",
            createdAt: today,
          }]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(await screen.findByText("Answer me")).toBeInTheDocument();
    expect(screen.getAllByText("09:08").length).toBeGreaterThanOrEqual(2);
  });
});

describe("NavbarInboxContent history details", () => {
  const historyEntry = {
    id: "permission:perm_1",
    kind: "permission" as const,
    item: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", title: "Approve write", createdAt: 1 },
    response: "once" as const,
    respondedAt: 2,
  };

  function renderHistory(onOpenHistory?: (entry: InboxHistoryItem) => void) {
    return render(
      <MantineProvider>
        <NavbarInboxContent
          count={0}
          questions={[]}
          permissions={[]}
          inboxHistory={[historyEntry]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onOpenHistory={onOpenHistory}
        />
      </MantineProvider>,
    );
  }

  it("opens the previous approval dialog from a card click and from the keyboard", async () => {
    const onOpenHistory = vi.fn();
    renderHistory(onOpenHistory);

    await userEvent.click(screen.getByText("Approve write"));
    expect(onOpenHistory).toHaveBeenCalledWith(historyEntry);

    // 卡片本身是键盘可激活的按钮，Enter 也能打开历史弹窗。
    fireEvent.keyDown(screen.getByRole("button", { name: /Approve write/ }), { key: "Enter" });
    expect(onOpenHistory).toHaveBeenCalledTimes(2);
  });

  it("does not make the card openable without an onOpenHistory handler", () => {
    renderHistory();

    expect(screen.queryByRole("button", { name: /Approve write/ })).not.toBeInTheDocument();
  });
});

describe("NavbarInboxContent history pagination", () => {
  function manyHistoryItems(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      id: `permission:perm_${i}`,
      kind: "permission" as const,
      item: { id: `perm_${i}`, deviceId: "dev_1", projectPath: "/workspace/app", sessionID: `ses_${i}`, title: `Permission ${i}`, createdAt: count - i },
      response: "once" as const,
      respondedAt: count - i + 1,
    }));
  }

  const baseProps = {
    count: 0,
    questions: [],
    permissions: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    sessionProjectIndex: {},
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("shows only 50 history items initially with Load more button", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent {...baseProps} inboxHistory={manyHistoryItems(120)} />
      </MantineProvider>,
    );

    expect(screen.getByText("Recent interactions")).toBeInTheDocument();
    expect(screen.getByText("Permission 0")).toBeInTheDocument();
    expect(screen.queryByText("Permission 60")).not.toBeInTheDocument();
    expect(screen.getByText("Load more (70 remaining)")).toBeInTheDocument();
  });

  it("loads more history items when Load more is clicked", async () => {
    render(
      <MantineProvider>
        <NavbarInboxContent {...baseProps} inboxHistory={manyHistoryItems(120)} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("Load more (70 remaining)"));
    expect(screen.getByText("Permission 99")).toBeInTheDocument();
    expect(screen.getByText("Load more (20 remaining)")).toBeInTheDocument();
  });

  it("does not show Load more when all history fits in one page", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent {...baseProps} inboxHistory={manyHistoryItems(30)} />
      </MantineProvider>,
    );

    expect(screen.queryByText(/Load more/)).not.toBeInTheDocument();
  });

  it("always shows pending questions and permissions regardless of history count", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          count={1}
          questions={[{
            id: "q_active",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_active",
            questions: [{ question: "Answer me", header: "Active", options: [{ label: "Yes", description: "" }] }],
            createdAt: 999,
          }]}
          inboxHistory={manyHistoryItems(120)}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Answer me")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit answer" })).toBeInTheDocument();
  });
});

describe("NavbarInboxContent permission command wrapping", () => {
  const baseProps = {
    count: 1,
    questions: [],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    sessionProjectIndex: {},
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("renders the Command <Code block> with the permission-command-code class for wrapping", () => {
    const longCommand = "npm run build -- --flag with-a-very-long-token-that-should-break-anywhere abcdefghijklmnopqrstuvwxyz0123456789";
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[{
            id: "perm_cmd_1",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_1",
            title: "Run command",
            metadata: { command: longCommand },
            createdAt: 1,
          }]}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Command")).toBeInTheDocument();
    const commandPre = screen.getByText(longCommand).closest("pre");
    expect(commandPre).not.toBeNull();
    expect(commandPre).toHaveClass("permission-command-code");
  });
});

describe("InboxSingleInteraction", () => {
  const baseProps = {
    answeringQuestionId: "",
    approvingPermissionAction: null,
    projectResources: [],
    opencodeProjects: [],
    sessionProjectIndex: {},
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  } as const;

  const samplePermission = {
    id: "perm_1",
    deviceId: "dev_1",
    projectPath: "/workspace/app",
    sessionID: "ses_1",
    title: "Approve",
    createdAt: 1,
  };

  function renderSinglePermission(overrides: Partial<Parameters<typeof InboxSingleInteraction>[0]> = {}) {
    const onRespondPermission = overrides.onRespondPermission ?? vi.fn();
    const utils = render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          onRespondPermission={onRespondPermission}
          {...overrides}
        />
      </MantineProvider>,
    );
    return { ...utils, onRespondPermission: onRespondPermission as ReturnType<typeof vi.fn> };
  }

  it("renders a semantic permission action group with stable action classes", () => {
    renderSinglePermission();
    expect(screen.getByRole("group", { name: "Permission response" })).toHaveClass("permission-actions");
    [
      { name: "Allow once", modifier: "permission-action--once" },
      { name: "Always allow", modifier: "permission-action--always" },
      { name: "Reject", modifier: "permission-action--reject" },
    ].forEach(({ name, modifier }) => {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveClass("permission-action", modifier);
      expect(button.querySelector(".permission-action-label")).toHaveTextContent(name);
    });
  });

  it("renders a single question with submission handlers", async () => {
    const onRespondQuestion = vi.fn();
    render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={{
            id: "q_only",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_1",
            questions: [{ question: "Pick one", header: "H", options: [{ label: "A", description: "" }] }],
            createdAt: 1,
          }}
          permission={null}
          onRespondQuestion={onRespondQuestion}
        />
      </MantineProvider>,
    );

    const option = screen.getByLabelText(/A/);
    await userEvent.click(option);
    const submit = screen.getByRole("button", { name: "Submit answer" });
    expect(submit).toBeInTheDocument();
    await userEvent.click(submit);
    expect(onRespondQuestion).toHaveBeenCalledWith(expect.objectContaining({ id: "q_only" }), [["A"]]);
  });

  it("shows an empty state when both interaction slots are null", () => {
    render(
      <MantineProvider>
        <InboxSingleInteraction {...baseProps} question={null} permission={null} />
      </MantineProvider>,
    );
    expect(screen.getByText("No pending interaction")).toBeInTheDocument();
  });

  describe.each([
    { key: "1", response: "once" as const, button: "Allow once" },
    { key: "2", response: "always" as const, button: "Always allow" },
    { key: "3", response: "reject" as const, button: "Reject" },
  ])("permission shortcut key $key", ({ key, response, button }) => {
    it(`invokes onRespondPermission with ${response}`, () => {
      const { onRespondPermission } = renderSinglePermission();
      fireEvent.keyDown(window, { key });
      expect(onRespondPermission).toHaveBeenCalledTimes(1);
      expect(onRespondPermission).toHaveBeenCalledWith(expect.objectContaining({ id: "perm_1" }), response);
    });

    it("advertises aria-keyshortcuts", () => {
      renderSinglePermission();
      expect(screen.getByRole("button", { name: button })).toHaveAttribute("aria-keyshortcuts", key);
    });
  });

  it("renders Kbd hints with stable classes and aria-hidden so button names stay exact", () => {
    renderSinglePermission();
    const once = screen.getByRole("button", { name: "Allow once" });
    expect(once.querySelector(".permission-action-key")).toBeInTheDocument();
    expect(once.querySelector(".permission-action-key")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("button", { name: "Always allow" }).querySelector(".permission-action-key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" }).querySelector(".permission-action-key")).toBeInTheDocument();
  });

  describe.each([
    { name: "busy approving action", props: { approvingPermissionAction: { id: "perm_1", response: "once" as const } } },
    { name: "readOnly", props: { readOnly: true as const } },
    { name: "defaultPrevented", eventProps: { key: "1" }, setup: (e: KeyboardEvent) => e.preventDefault() },
    { name: "repeat", eventProps: { key: "1", repeat: true } },
    { name: "isComposing", eventProps: { key: "1", isComposing: true } },
    { name: "Shift modifier", eventProps: { key: "1", shiftKey: true } },
    { name: "Ctrl modifier", eventProps: { key: "1", ctrlKey: true } },
    { name: "Meta modifier", eventProps: { key: "1", metaKey: true } },
    { name: "Alt modifier", eventProps: { key: "1", altKey: true } },
    { name: "unrelated digit", eventProps: { key: "4" } },
  ] as const)("guard: $name", (testCase) => {
    it("does not invoke onRespondPermission", () => {
      const { onRespondPermission } = renderSinglePermission("props" in testCase ? testCase.props : {});
      const k = "eventProps" in testCase && testCase.eventProps?.key ? testCase.eventProps.key : "1";
      const rest = "eventProps" in testCase ? { ...testCase.eventProps } : {};
      if ("setup" in testCase && testCase.setup) {
        const event = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...rest });
        testCase.setup(event);
        window.dispatchEvent(event);
      } else {
        fireEvent.keyDown(window, { key: k, ...rest });
      }
      expect(onRespondPermission).not.toHaveBeenCalled();
    });
  });

  it("does not fire when target is an editable element", () => {
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          onRespondPermission={onRespondPermission}
        />
        <textarea aria-label="editor" />
      </MantineProvider>,
    );
    fireEvent.keyDown(screen.getByLabelText("editor"), { key: "1" });
    expect(onRespondPermission).not.toHaveBeenCalled();
  });

  it("prevents default and stops propagation on valid shortcut", () => {
    const { onRespondPermission } = renderSinglePermission();
    const event = new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true });
    const stopPropagation = vi.spyOn(event, "stopPropagation");
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalled();
    expect(onRespondPermission).toHaveBeenCalledTimes(1);
  });

  it("exact-once latch: rapid 1/2/3 keys produce exactly one call with the first response", () => {
    const { onRespondPermission } = renderSinglePermission();
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "2" });
    fireEvent.keyDown(window, { key: "3" });
    expect(onRespondPermission).toHaveBeenCalledTimes(1);
    expect(onRespondPermission).toHaveBeenCalledWith(expect.anything(), "once");
  });

  it("latch resets after approvingPermissionAction returns to null", () => {
    const onRespondPermission = vi.fn();
    const { rerender } = render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    fireEvent.keyDown(window, { key: "1" });
    expect(onRespondPermission).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "2" });
    expect(onRespondPermission).toHaveBeenCalledTimes(1);

    rerender(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          approvingPermissionAction={{ id: "perm_1", response: "once" }}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    rerender(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          approvingPermissionAction={null}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    fireEvent.keyDown(window, { key: "3" });
    expect(onRespondPermission).toHaveBeenCalledTimes(2);
    expect(onRespondPermission).toHaveBeenLastCalledWith(expect.anything(), "reject");
  });

  it("latch resets when (deviceId, id) changes — same id on different device fires for the new permission", () => {
    const onRespondPermission = vi.fn();
    const { rerender } = render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={samplePermission}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    fireEvent.keyDown(window, { key: "1" });
    expect(onRespondPermission).toHaveBeenCalledTimes(1);
    expect(onRespondPermission).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: "dev_1", id: "perm_1" }), "once");

    fireEvent.keyDown(window, { key: "2" });
    expect(onRespondPermission).toHaveBeenCalledTimes(1);

    rerender(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={{ ...samplePermission, deviceId: "dev_2" }}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    fireEvent.keyDown(window, { key: "3" });
    expect(onRespondPermission).toHaveBeenCalledTimes(2);
    expect(onRespondPermission).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: "dev_2", id: "perm_1" }), "reject");
  });

  it("listener is removed and stale callbacks do not fire after unmount", () => {
    const { unmount, onRespondPermission } = renderSinglePermission();
    unmount();
    fireEvent.keyDown(window, { key: "1" });
    expect(onRespondPermission).not.toHaveBeenCalled();
  });

  it("suppresses shortcuts when a competing menu overlay is open and does not contain the root", () => {
    const { onRespondPermission } = renderSinglePermission();
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    try {
      fireEvent.keyDown(window, { key: "1" });
      expect(onRespondPermission).not.toHaveBeenCalled();
    } finally {
      document.body.removeChild(menu);
    }
  });

  it("does not suppress when the containing dialog is the permission's own modal", () => {
    const { onRespondPermission, container } = renderSinglePermission();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.appendChild(container);
    document.body.appendChild(dialog);
    try {
      fireEvent.keyDown(window, { key: "3" });
      expect(onRespondPermission).toHaveBeenCalledTimes(1);
      expect(onRespondPermission).toHaveBeenCalledWith(expect.anything(), "reject");
    } finally {
      document.body.removeChild(dialog);
    }
  });

  it("suppresses when a separate menu overlays the permission's own dialog", () => {
    const { onRespondPermission, container } = renderSinglePermission();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.appendChild(container);
    document.body.appendChild(dialog);
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    try {
      fireEvent.keyDown(window, { key: "1" });
      expect(onRespondPermission).not.toHaveBeenCalled();
    } finally {
      document.body.removeChild(menu);
      document.body.removeChild(dialog);
    }
  });
});

describe("NavbarInboxContent pending approvals", () => {
  const baseProps = {
    count: 1,
    questions: [],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    sessionProjectIndex: {},
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  const permission = {
    id: "perm_multi",
    deviceId: "dev_1",
    projectPath: "/workspace/app",
    sessionID: "ses_1",
    title: "Approve",
    createdAt: 1,
  };

  it("hides approval buttons and opens the review dialog from the pending permission card", async () => {
    const onRespondPermission = vi.fn();
    const onOpenInteraction = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[{ ...permission, metadata: { command: "npm test" } }]}
          onRespondPermission={onRespondPermission}
          onOpenInteraction={onOpenInteraction}
        />
      </MantineProvider>,
    );

    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Always allow" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
    ["1", "2", "3"].forEach((key) => fireEvent.keyDown(window, { key }));
    expect(onRespondPermission).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Review request" }));
    expect(onOpenInteraction).toHaveBeenCalledTimes(1);
    expect(onOpenInteraction).toHaveBeenCalledWith({ kind: "permission", item: expect.objectContaining({ id: "perm_multi" }) });
  });

  it("opens the dialog when the card body is clicked", async () => {
    const onOpenInteraction = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxContent {...baseProps} permissions={[permission]} onOpenInteraction={onOpenInteraction} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("Approve"));
    expect(onOpenInteraction).toHaveBeenCalledTimes(1);
  });

  it("does not open the dialog when a details block inside the card is clicked", async () => {
    const onOpenInteraction = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[{ ...permission, metadata: { command: "npm test" } }]}
          onOpenInteraction={onOpenInteraction}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("Details"));
    expect(onOpenInteraction).not.toHaveBeenCalled();
  });

  it("opens the dialog from an operable Pi approval card without approval buttons", async () => {
    const onOpenInteraction = vi.fn();
    const approval = {
      id: "pia_1",
      deviceId: "dev_1",
      projectPath: "pi-project:pip_1",
      sessionId: "pis_1",
      tool: "bash" as const,
      command: "printf private-command",
      createdAt: "2026-08-21T09:00:00Z",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[]}
          piApprovals={[approval]}
          canRespondPiApproval={() => true}
          onOpenInteraction={onOpenInteraction}
        />
      </MantineProvider>,
    );

    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByText(approval.command)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Review request" }));
    expect(onOpenInteraction).toHaveBeenCalledWith({ kind: "pi-approval", item: expect.objectContaining({ id: "pia_1" }) });
  });
});

describe("NavbarInboxContent permission session title", () => {
  const samplePermission = {
    id: "perm_1",
    deviceId: "dev_1",
    projectPath: "/workspace/app",
    sessionID: "ses_1",
    title: "Approve",
    createdAt: 1,
  };

  const baseProps = {
    count: 1,
    questions: [],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("displays indexed session title without raw session ID", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[samplePermission]}
          sessionProjectIndex={{ ses_1: { projectPath: "/workspace/app", title: "My session", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("My session")).toBeInTheDocument();
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
    expect(screen.queryByText("ses_1")).not.toBeInTheDocument();
  });

  it("displays shortened session ID once as fallback when title is unresolved", () => {
    const longSessionPermission = {
      ...samplePermission,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[longSessionPermission]}
          sessionProjectIndex={{}}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText(longSessionPermission.sessionID)).not.toBeInTheDocument();
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
  });

  it("does not render a cached title associated with a different device", () => {
    const longSessionPermission = {
      ...samplePermission,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[longSessionPermission]}
          sessionProjectIndex={{ [longSessionPermission.sessionID]: { projectPath: "/workspace/app", title: "Other device title", deviceId: "dev_other" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Other device title")).not.toBeInTheDocument();
    expect(screen.queryByText(longSessionPermission.sessionID)).not.toBeInTheDocument();
  });

  it("falls back to short session ID for untagged legacy entries", () => {
    const longSessionPermission = {
      ...samplePermission,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[longSessionPermission]}
          sessionProjectIndex={{ [longSessionPermission.sessionID]: { projectPath: "/workspace/app", title: "Legacy title" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Legacy title")).not.toBeInTheDocument();
  });

  it("keeps explicit permission projectPath authoritative even when index belongs to another device", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[{ ...samplePermission, projectPath: "/workspace/explicit" }]}
          sessionProjectIndex={{ ses_1: { projectPath: "/workspace/other-device", title: "Other device title", deviceId: "dev_other" } }}
          opencodeProjects={[{ id: "proj_explicit", worktree: "/workspace/explicit" }]}
          projectResources={[{ id: "res_explicit", deviceId: "dev_1", ownerUserId: "usr_1", directory: "/workspace/explicit", title: "Explicit Resource", createdAt: "", updatedAt: "" }]}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Explicit Resource")).toBeInTheDocument();
    expect(screen.queryByText("Other device title")).not.toBeInTheDocument();
  });

  it("does not use same-device indexed title when workspace differs from explicit permission path", () => {
    const longSessionPermission = {
      ...samplePermission,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
      projectPath: "/workspace/explicit",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          permissions={[longSessionPermission]}
          sessionProjectIndex={{ [longSessionPermission.sessionID]: { projectPath: "/workspace/other", title: "Wrong workspace title", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Wrong workspace title")).not.toBeInTheDocument();
  });
});

describe("NavbarInboxContent question session title", () => {
  const sampleQuestion = {
    id: "q_1",
    deviceId: "dev_1",
    projectPath: "/workspace/app",
    sessionID: "ses_1",
    questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }],
    createdAt: 1,
  };

  const baseProps = {
    count: 1,
    permissions: [],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("displays indexed session title for pending question without raw session ID", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[sampleQuestion]}
          sessionProjectIndex={{ ses_1: { projectPath: "/workspace/app", title: "My session", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("My session")).toBeInTheDocument();
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
    expect(screen.queryByText("ses_1")).not.toBeInTheDocument();
  });

  it("displays shortened session ID once as fallback when question title is unresolved", () => {
    const longSessionQuestion = {
      ...sampleQuestion,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[longSessionQuestion]}
          sessionProjectIndex={{}}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText(longSessionQuestion.sessionID)).not.toBeInTheDocument();
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
  });

  it("rejects cached title associated with a different device for pending questions", () => {
    const longSessionQuestion = {
      ...sampleQuestion,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[longSessionQuestion]}
          sessionProjectIndex={{ [longSessionQuestion.sessionID]: { projectPath: "/workspace/app", title: "Other device title", deviceId: "dev_other" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Other device title")).not.toBeInTheDocument();
  });

  it("falls back to short session ID for untagged legacy question entries", () => {
    const longSessionQuestion = {
      ...sampleQuestion,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[longSessionQuestion]}
          sessionProjectIndex={{ [longSessionQuestion.sessionID]: { projectPath: "/workspace/app", title: "Legacy title" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Legacy title")).not.toBeInTheDocument();
  });

  it("rejects same-device indexed title when workspace differs from explicit question path", () => {
    const longSessionQuestion = {
      ...sampleQuestion,
      sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
      projectPath: "/workspace/explicit",
    };
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[longSessionQuestion]}
          sessionProjectIndex={{ [longSessionQuestion.sessionID]: { projectPath: "/workspace/other", title: "Wrong workspace title", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    const expectedShort = "ses_abcd...1234";
    expect(screen.getByText(expectedShort)).toBeInTheDocument();
    expect(screen.queryByText("Wrong workspace title")).not.toBeInTheDocument();
  });
});

describe("NavbarInboxContent question history session title", () => {
  const baseProps = {
    count: 0,
    questions: [],
    permissions: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("history question card shows exact indexed session title and hides raw ID", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          inboxHistory={[
            {
              id: "question:q_hist_1",
              kind: "question",
              item: {
                id: "q_hist_1",
                deviceId: "dev_1",
                projectPath: "/workspace/app",
                sessionID: "ses_hist",
                questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }],
                createdAt: 1,
              },
              answers: [["A"]],
              respondedAt: 2,
            },
          ]}
          sessionProjectIndex={{ ses_hist: { projectPath: "/workspace/app", title: "History session", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("History session")).toBeInTheDocument();
    expect(screen.queryByText("ID")).not.toBeInTheDocument();
    expect(screen.queryByText("ses_hist")).not.toBeInTheDocument();
  });
});

describe("interactionSessionName", () => {
  const baseItem = { id: "q_1", deviceId: "dev_1", sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234" };

  it("returns indexed title for a pathless question when the device matches", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    const index = { ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Pathless title", deviceId: "dev_1" } };
    expect(interactionSessionName(item, index)).toBe("Pathless title");
  });

  it("returns indexed title for a pathless question with empty projectPath when the device matches", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    const index = { ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Empty path title", deviceId: "dev_1" } };
    expect(interactionSessionName(item, index)).toBe("Empty path title");
  });

  it("falls back to short session ID for a pathless question when the indexed entry belongs to a different device", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    const index = { ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Wrong device title", deviceId: "dev_other" } };
    expect(interactionSessionName(item, index)).toBe("ses_abcd...1234");
  });

  it("falls back to short session ID for a pathless question when the indexed entry is untagged", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    const index = { ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Legacy title" } };
    expect(interactionSessionName(item, index)).toBe("ses_abcd...1234");
  });

  it("uses the device-scoped sessionTitles entry when the index has no title", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    expect(interactionSessionName(item, {}, { "dev_1:ses_abcdefghijklmnopqrstuvwxyz1234": "Scoped title" })).toBe("Scoped title");
  });

  it("ignores sessionTitles entries that belong to another device", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    expect(interactionSessionName(item, {}, { "dev_other:ses_abcdefghijklmnopqrstuvwxyz1234": "Other device title" })).toBe("ses_abcd...1234");
  });

  it("uses an unscoped sessionTitles entry when no device-scoped one exists", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    expect(interactionSessionName(item, {}, { ses_abcdefghijklmnopqrstuvwxyz1234: "Unscoped title" })).toBe("Unscoped title");
  });

  it("prefers the device-exact indexed title over the sessionTitles fallback", () => {
    const item = { ...baseItem, projectPath: "", questions: [] as never, createdAt: 1 };
    const index = { ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Indexed title", deviceId: "dev_1" } };
    expect(interactionSessionName(item, index, { "dev_1:ses_abcdefghijklmnopqrstuvwxyz1234": "Fallback title" })).toBe("Indexed title");
  });
});

describe("NavbarInboxContent pathless question session title", () => {
  const baseProps = {
    count: 1,
    permissions: [],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("shows indexed title for a pathless question with same-device indexed entry", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[{
            id: "q_pathless",
            deviceId: "dev_1",
            projectPath: "",
            sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
            questions: [{ question: "Pick", header: "H", options: [{ label: "A", description: "" }] }],
            createdAt: 1,
          }]}
          sessionProjectIndex={{ ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Pathless title", deviceId: "dev_1" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Pathless title")).toBeInTheDocument();
    expect(screen.queryByText("ses_abcd...1234")).not.toBeInTheDocument();
  });

  it("falls back to short session ID for a pathless question when indexed entry is wrong-device", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[{
            id: "q_pathless_wrong_device",
            deviceId: "dev_1",
            projectPath: "",
            sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
            questions: [{ question: "Pick", header: "H", options: [{ label: "A", description: "" }] }],
            createdAt: 1,
          }]}
          sessionProjectIndex={{ ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Wrong device title", deviceId: "dev_other" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("ses_abcd...1234")).toBeInTheDocument();
    expect(screen.queryByText("Wrong device title")).not.toBeInTheDocument();
  });

  it("falls back to short session ID for a pathless question when indexed entry is untagged", () => {
    render(
      <MantineProvider>
        <NavbarInboxContent
          {...baseProps}
          questions={[{
            id: "q_pathless_untagged",
            deviceId: "dev_1",
            projectPath: "",
            sessionID: "ses_abcdefghijklmnopqrstuvwxyz1234",
            questions: [{ question: "Pick", header: "H", options: [{ label: "A", description: "" }] }],
            createdAt: 1,
          }]}
          sessionProjectIndex={{ ses_abcdefghijklmnopqrstuvwxyz1234: { projectPath: "/workspace/app", title: "Legacy title" } }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("ses_abcd...1234")).toBeInTheDocument();
    expect(screen.queryByText("Legacy title")).not.toBeInTheDocument();
  });
});
