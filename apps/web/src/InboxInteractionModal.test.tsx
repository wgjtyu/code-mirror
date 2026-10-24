import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InboxHistoryApprovalDialog, InboxInteractionModal } from "./InboxInteractionModal";
import type { InboxInteraction } from "./inboxPresentation";
import type { InboxHistoryItem, PendingPiApproval } from "./store";
import { listPiApprovalHistory } from "./api";

const piApprovalHistoryItem = vi.hoisted(() => ({
  id: "pia_1",
  sessionId: "native_1",
  tool: "bash" as const,
  path: "/workspace/app/script.sh",
  command: "npm run deploy",
  decision: "session" as const,
  decisionSource: "user" as const,
  status: "succeeded" as const,
  requestedAt: "2026-01-01T00:00:01.000Z",
  decidedAt: "2026-01-01T00:00:02.000Z",
}));

// Pi 审批的命令和路径不存浏览器，弹窗打开时从 Agent 审批历史按需读取。
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    listPiApprovalHistory: vi.fn().mockResolvedValue({ items: [piApprovalHistoryItem], offset: 0, total: 1 }),
  };
});

const approval: PendingPiApproval = {
  id: "pia_1",
  deviceId: "dev_1",
  projectPath: "/workspace/app",
  sessionId: "native_1",
  tool: "write",
  path: "/workspace/app/file.ts",
  createdAt: "2026-08-21T09:00:00Z",
};
const interaction: InboxInteraction = { kind: "pi-approval", item: approval };
const historyEntry: InboxHistoryItem = {
  id: "pi-history:pia_1",
  kind: "pi-approval",
  item: { deviceId: "dev_1", sessionId: "native_1", tool: "bash" },
  response: "session",
  respondedAt: Date.parse("2026-01-01T00:00:02.000Z"),
};

function renderModal(ui: React.ReactElement) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

describe("InboxInteractionModal", () => {
  beforeEach(() => {
    vi.mocked(listPiApprovalHistory).mockResolvedValue({ items: [piApprovalHistoryItem], offset: 0, total: 1 });
  });

  it("shows queue and working state and disables closing while busy", () => {
    renderModal(
      <InboxInteractionModal
        interaction={interaction}
        approvingPiApprovalAction={{ id: approval.id, decision: "once" }}
        sessionProjectIndex={{}}
        pendingQueueCount={2}
        onLater={vi.fn()}
        dismissDisabled
      />,
    );

    expect(screen.getAllByText("Pi requests tool approval").length).toBeGreaterThan(0);
    expect(screen.getByText("Inbox")).toBeInTheDocument();
    expect(screen.getByText("2 more queued")).toBeInTheDocument();
    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(screen.getByTestId("inbox-modal-later-button")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close inbox interaction" })).toBeInTheDocument();
  });

  it("closes from the footer button", async () => {
    const onLater = vi.fn();
    renderModal(
      <InboxInteractionModal
        interaction={interaction}
        sessionProjectIndex={{}}
        pendingQueueCount={0}
        onLater={onLater}
      />,
    );

    await userEvent.click(screen.getByTestId("inbox-modal-later-button"));
    expect(onLater).toHaveBeenCalledOnce();
  });
});

describe("InboxHistoryApprovalDialog", () => {
  const inboxProps = {
    count: 0,
    inboxHistory: [historyEntry],
    sessionProjectIndex: {},
  };

  it("shows the decision and fetched command and path read-only", async () => {
    renderModal(<InboxHistoryApprovalDialog entry={historyEntry} inboxProps={inboxProps} onClose={vi.fn()} />);

    expect(screen.getAllByText("Pi requests tool approval").length).toBeGreaterThan(0);
    expect(screen.getByText("Allowed for session")).toBeInTheDocument();
    expect(await screen.findByText("npm run deploy")).toBeInTheDocument();
    expect(screen.getByText("/workspace/app/script.sh")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  });

  it("notes when the original approval details are unavailable", async () => {
    vi.mocked(listPiApprovalHistory).mockResolvedValueOnce({ items: [], offset: 0, total: 0 });
    renderModal(<InboxHistoryApprovalDialog entry={historyEntry} inboxProps={inboxProps} onClose={vi.fn()} />);

    expect(await screen.findByText("The original command and path are unavailable.")).toBeInTheDocument();
    expect(screen.queryByText("npm run deploy")).not.toBeInTheDocument();
  });

  it("closes from the history footer button", async () => {
    const onClose = vi.fn();
    renderModal(<InboxHistoryApprovalDialog entry={historyEntry} inboxProps={inboxProps} onClose={onClose} />);

    await userEvent.click(screen.getByTestId("inbox-modal-close-button"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
