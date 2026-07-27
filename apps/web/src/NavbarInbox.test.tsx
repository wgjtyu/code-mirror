import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { InboxSingleInteraction, NavbarInboxContent, NavbarInboxPopover } from "./NavbarInbox";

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

  it("renders a single permission with action handlers", () => {
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider>
        <InboxSingleInteraction
          {...baseProps}
          question={null}
          permission={{
            id: "perm_only",
            deviceId: "dev_1",
            projectPath: "/workspace/app",
            sessionID: "ses_1",
            title: "Approve",
            createdAt: 1,
          }}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always allow" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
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
});
