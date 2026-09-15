import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { SessionApprovalHistoryModal, sessionApprovalHistory } from "./SessionApprovalHistoryModal";
import type { InboxHistoryItem } from "./store";

function permissionHistory(index: number, overrides: Partial<Extract<InboxHistoryItem, { kind: "permission" }>["item"]> = {}): Extract<InboxHistoryItem, { kind: "permission" }> {
  return {
    id: `permission_${index}`,
    kind: "permission",
    item: {
      id: `per_${index}`,
      deviceId: "dev_1",
      projectPath: "/workspace/project",
      sessionID: "ses_1",
      title: `Approval ${index}`,
      createdAt: index,
      ...overrides,
    },
    response: index % 2 === 0 ? "once" : "reject",
    respondedAt: index,
  };
}

describe("SessionApprovalHistoryModal", () => {
  it("filters the selected device and session and sorts decisions newest first", () => {
    const question: InboxHistoryItem = {
      id: "question_1",
      kind: "question",
      item: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/project", sessionID: "ses_1", questions: [], createdAt: 4 },
      respondedAt: 4,
    };
    const history = [
      permissionHistory(1),
      permissionHistory(3),
      permissionHistory(2),
      permissionHistory(5, { deviceId: "dev_2" }),
      permissionHistory(6, { sessionID: "ses_2" }),
      question,
    ];

    expect(sessionApprovalHistory(history, "dev_1", "ses_1").map((item) => item.id)).toEqual([
      "permission_3",
      "permission_2",
      "permission_1",
    ]);
  });

  it("includes Pi approvals by their Pi session identity", async () => {
    const piHistory: InboxHistoryItem = {
      id: "pi-approval_1",
      kind: "pi-approval",
      item: {
        deviceId: "dev_1",
        sessionId: "pis_1",
        tool: "bash",
      },
      response: "session",
      respondedAt: 4,
    };
    render(
      <MantineProvider>
        <SessionApprovalHistoryModal deviceId="dev_1" history={[piHistory]} sessionId="pis_1" />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "View session approval history" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("Pi bash request handled")).toBeInTheDocument();
    expect(within(modal).getByText("Allowed for session")).toBeInTheDocument();
  });

  it("opens from the message-list action and paginates approval records", async () => {
    const history = Array.from({ length: 12 }, (_, index) => permissionHistory(index + 1));
    render(
      <MantineProvider>
        <SessionApprovalHistoryModal deviceId="dev_1" history={history} sessionId="ses_1" />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "View session approval history" }));
    const modal = await screen.findByRole("dialog");
    expect(within(modal).getByText("Approval 12")).toBeInTheDocument();
    expect(within(modal).queryByText("Approval 2")).not.toBeInTheDocument();
    expect(within(modal).getByText("1–10 of 12")).toBeInTheDocument();

    fireEvent.click(within(modal).getByRole("button", { name: "2" }));
    expect(within(modal).getByText("Approval 2")).toBeInTheDocument();
    expect(within(modal).getByText("Approval 1")).toBeInTheDocument();
    expect(within(modal).queryByText("Approval 12")).not.toBeInTheDocument();
    expect(within(modal).getByText("11–12 of 12")).toBeInTheDocument();
  });

  it("shows an empty state when the session has no approval records", async () => {
    render(
      <MantineProvider>
        <SessionApprovalHistoryModal deviceId="dev_1" history={[]} sessionId="ses_1" />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "View session approval history" }));
    expect(await screen.findByText("No approval records")).toBeInTheDocument();
  });
});
