import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { SessionDeletionModal } from "./SessionDeletionModal";
import type { SessionDeletionState } from "./useSessionDeletion";

function state(overrides: Partial<SessionDeletionState> = {}): SessionDeletionState {
  return {
    busy: false,
    close: vi.fn(),
    error: "",
    isPending: () => false,
    open: vi.fn(),
    pendingById: new Set(),
    remove: vi.fn(),
    target: null,
    ...overrides,
  };
}

function renderModal(stateValue: SessionDeletionState, onConfirm = vi.fn(), onClose = vi.fn()) {
  return render(
    <MantineProvider>
      <SessionDeletionModal state={stateValue} onClose={onClose} onConfirm={onConfirm} />
    </MantineProvider>,
  );
}

describe("SessionDeletionModal", () => {
  it("does not render anything when no target is set", () => {
    const { container } = renderModal(state());
    expect(container.querySelector("[role='dialog']")).not.toBeInTheDocument();
  });

  it("deletes on click without typing the title", async () => {
    const onConfirm = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
      }),
      onConfirm,
    );
    expect(screen.queryByLabelText("Confirm session title")).not.toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Delete session" });
    expect(submit).not.toBeDisabled();
    await userEvent.click(submit);
    expect(onConfirm).toHaveBeenCalled();
  });

  it("disables the delete button while busy", () => {
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
        busy: true,
      }),
    );
    expect(screen.getByRole("button", { name: "Delete session" })).toBeDisabled();
  });

  it("surfaces the deletion error returned from the API", () => {
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
        error: "forbidden",
      }),
    );
    expect(screen.getByText("forbidden")).toBeInTheDocument();
  });

  it("calls onClose when cancel is clicked", async () => {
    const onClose = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
      }),
      vi.fn(),
      onClose,
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("ignores close attempts while busy", async () => {
    const onClose = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
        busy: true,
      }),
      vi.fn(),
      onClose,
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
  });
});
