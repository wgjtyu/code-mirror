import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { reviewerErrorLabel, SessionApprovalHistoryModal, sessionApprovalHistory } from "./SessionApprovalHistoryModal";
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
  it("describes stable reviewer failure categories for users", () => {
    expect(reviewerErrorLabel("reviewer_auth_failed")).toBe("The reviewer provider rejected its credentials");
    expect(reviewerErrorLabel("reviewer_rate_limited")).toBe("The reviewer provider rate-limited the request");
    expect(reviewerErrorLabel("reviewer_transport_failed")).toBe("The Agent could not complete the Pi sidecar request");
    expect(reviewerErrorLabel("future_code")).toBe("Unknown reviewer failure (future_code)");
  });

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

  it("loads complete Pi audit details from the Agent", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      items: [{
        id: "pitr_auto", sessionId: "pis_1", tool: "bash", command: "npm test -- --run",
        decision: "once", decisionSource: "llm", status: "succeeded",
        reviewerOutcome: "allow", reviewerDurationMs: 16260, providerId: "anthropic", modelId: "review-model", policy: "balanced-v1", reason: "Focused test command is relevant.",
        requestedAt: "2026-08-21T09:00:00Z", decidedAt: "2026-08-21T09:00:00Z",
        startedAt: "2026-08-21T09:00:00Z", finishedAt: "2026-08-21T09:00:02Z", durationMs: 2000,
      }, {
        id: "pitr_auth_error", sessionId: "pis_1", tool: "bash", command: "npm test",
        decision: "once", decisionSource: "user", status: "succeeded",
        reviewerOutcome: "error", reviewerDurationMs: 18, providerId: "anthropic", modelId: "review-model", policy: "balanced-v2", reason: "reviewer_auth_failed",
        requestedAt: "2026-08-21T09:01:00Z", decidedAt: "2026-08-21T09:01:01Z",
        startedAt: "2026-08-21T09:01:01Z", finishedAt: "2026-08-21T09:01:02Z", durationMs: 2000,
      }],
      offset: 0,
      total: 2,
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <MantineProvider>
        <SessionApprovalHistoryModal agentHistory deviceId="dev_1" history={[]} sessionId="pis_1" />
      </MantineProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "View session approval history" }));
    const modal = await screen.findByRole("dialog");
    expect(await within(modal).findByText("npm test -- --run")).toBeInTheDocument();
    expect(within(modal).getByText("Third-party LLM")).toBeInTheDocument();
    expect(within(modal).getByText("Reason: Focused test command is relevant.")).toBeInTheDocument();
    expect(within(modal).getByText("Reviewer outcome: allow · LLM duration: 16.26 s")).toBeInTheDocument();
    expect(within(modal).getByText("Reviewer outcome: error · LLM duration: 18 ms")).toBeInTheDocument();
    expect(within(modal).getByText("Reviewer error: The reviewer provider rejected its credentials")).toBeInTheDocument();
    expect(within(modal).getAllByText("succeeded")).toHaveLength(2);
    expect(within(modal).getAllByText("2000 ms")).toHaveLength(2);
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit];
    expect(JSON.parse(String(call[1].body))).toEqual({ operation: "approval.history", sessionId: "pis_1", offset: 0, limit: 10 });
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
