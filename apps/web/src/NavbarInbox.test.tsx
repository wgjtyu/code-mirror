import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { InboxSingleInteraction, NavbarInboxContent } from "./NavbarInbox";
import type { InboxHistoryItem, PendingPiApproval } from "./store";

const approval: PendingPiApproval = {
  id: "pia_1",
  deviceId: "dev_1",
  projectPath: "/workspace/app",
  sessionId: "native_1",
  tool: "bash",
  command: "printf private-command",
  reviewerFeedback: "The command purpose is ambiguous; verify it before continuing.",
  createdAt: "2026-08-21T09:00:00Z",
};

function renderInbox(ui: React.ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

describe("NavbarInboxContent", () => {
  it("keeps sensitive details and response buttons out of the inbox list", () => {
    renderInbox(
      <NavbarInboxContent
        count={1}
        piApprovals={[approval]}
        inboxHistory={[]}
        projectResources={[]}
        sessionProjectIndex={{}}
        canRespondPiApproval={() => true}
        onOpenInteraction={vi.fn()}
      />,
    );

    expect(screen.getByText("Pi requests tool approval")).toBeInTheDocument();
    expect(screen.queryByText(approval.command!)).not.toBeInTheDocument();
    expect(screen.queryByText(approval.reviewerFeedback!)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Note for the model (optional)")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review request" })).toBeInTheDocument();
  });

  it("opens the review dialog from an operable approval card", async () => {
    const onOpenInteraction = vi.fn();
    renderInbox(
      <NavbarInboxContent
        count={1}
        piApprovals={[approval]}
        inboxHistory={[]}
        projectResources={[]}
        sessionProjectIndex={{}}
        canRespondPiApproval={() => true}
        onOpenInteraction={onOpenInteraction}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Review request" }));
    expect(onOpenInteraction).toHaveBeenCalledWith({
      kind: "pi-approval",
      item: expect.objectContaining({ id: "pia_1" }),
    });
  });

  it("shows project and scoped session titles instead of raw IDs", () => {
    renderInbox(
      <NavbarInboxContent
        count={1}
        piApprovals={[approval]}
        inboxHistory={[]}
        projectResources={[
          {
            id: "proj_1",
            deviceId: "dev_1",
            ownerUserId: "usr_1",
            directory: "/workspace/app",
            title: "Code Mirror",
            createdAt: "",
            updatedAt: "",
          },
        ]}
        sessionProjectIndex={{}}
        sessionTitles={{ "dev_1:native_1": "Refactor login flow" }}
        canRespondPiApproval={() => true}
      />,
    );

    expect(screen.getByText("Code Mirror")).toBeInTheDocument();
    expect(screen.getByText("Refactor login flow")).toBeInTheDocument();
    expect(screen.queryByText("native_1")).not.toBeInTheDocument();
  });

  it("limits history to one page and loads more on request", async () => {
    const history = manyHistoryItems(120);
    renderInbox(<NavbarInboxContent count={0} piApprovals={[]} inboxHistory={history} sessionProjectIndex={{}} />);

    expect(screen.getByText("Recent interactions")).toBeInTheDocument();
    expect(screen.getAllByText("Pi bash request handled")).toHaveLength(50);
    expect(screen.getByText("Load more (70 remaining)")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Load more (70 remaining)"));
    expect(screen.getAllByText("Pi bash request handled")).toHaveLength(100);
    expect(screen.getByText("Load more (20 remaining)")).toBeInTheDocument();
  });

  it("opens a history entry from its keyboard-accessible card", async () => {
    const onOpenHistory = vi.fn();
    const entry = manyHistoryItems(1)[0];
    renderInbox(
      <NavbarInboxContent
        count={0}
        piApprovals={[]}
        inboxHistory={[entry]}
        sessionProjectIndex={{}}
        onOpenHistory={onOpenHistory}
      />,
    );

    const card = screen.getByRole("button", { name: /Pi bash request handled/ });
    card.focus();
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onOpenHistory).toHaveBeenCalledWith(entry);
  });
});

describe("InboxSingleInteraction", () => {
  it("keeps response buttons outside the scrollable detail region", () => {
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={vi.fn()}
      />,
    );

    const detailRegion = document.querySelector(".permission-card-content");
    expect(detailRegion).not.toBeNull();
    expect(detailRegion).toContainElement(screen.getByText(approval.command!));
    expect(detailRegion).not.toContainElement(screen.getByRole("button", { name: "Allow once" }));
  });

  it("shows exact details and maps shortcut 2 to a session decision", () => {
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );

    expect(screen.getByText(approval.command!)).toBeInTheDocument();
    expect(screen.getByText("LLM reviewer requested your decision")).toBeInTheDocument();
    expect(screen.getByText(approval.reviewerFeedback!)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow for session" })).toHaveAttribute("aria-keyshortcuts", "2");

    fireEvent.keyDown(window, { key: "2" });
    expect(onRespond).toHaveBeenCalledWith(approval, "session", undefined);
  });

  it("hides the session decision for Antigravity approvals", () => {
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={{ ...approval, backend: "agy" }}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );
    expect(screen.queryByRole("button", { name: "Allow for session" })).toBeNull();
    expect(screen.getByText("Antigravity requests tool approval")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "2" });
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("sends the optional note with the decision", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );

    const note = "Keep the replacement short.";
    await user.type(screen.getByLabelText("Note for the model (optional)"), note);
    await user.click(screen.getByRole("button", { name: "Allow once" }));
    expect(onRespond).toHaveBeenCalledWith(approval, "once", note);
  });

  it("includes the note when a keyboard shortcut submits", async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );

    await user.type(screen.getByLabelText("Note for the model (optional)"), "Use the safer path.");
    fireEvent.keyDown(window, { key: "3" });
    expect(onRespond).toHaveBeenCalledWith(approval, "reject", "Use the safer path.");
  });

  it("blocks decisions when the note exceeds the byte limit", () => {
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={null}
        projectResources={[]}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );

    fireEvent.change(screen.getByLabelText("Note for the model (optional)"), { target: { value: "审".repeat(400) } });
    expect(screen.getByText("Note must be 1024 bytes or less.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
    fireEvent.keyDown(window, { key: "1" });
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("does not respond while a decision is in flight", () => {
    const onRespond = vi.fn();
    renderInbox(
      <InboxSingleInteraction
        piApproval={approval}
        approvingPiApprovalAction={{ id: approval.id, decision: "once" }}
        sessionProjectIndex={{}}
        onRespondPiApproval={onRespond}
      />,
    );

    fireEvent.keyDown(window, { key: "2" });
    expect(onRespond).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled();
  });
});

function manyHistoryItems(count: number): InboxHistoryItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `pi-history:${index}`,
    kind: "pi-approval" as const,
    item: { deviceId: "dev_1", sessionId: `native_${index}`, tool: "bash" as const },
    response: "once" as const,
    respondedAt: 1_800_000_000_000 - index,
  }));
}
