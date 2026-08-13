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

  it("disables the confirm button until the title confirmation matches", () => {
    const onConfirm = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
      }),
      onConfirm,
    );
    const submit = screen.getByRole("button", { name: "Delete session" });
    expect(submit).toBeDisabled();
  });

  it("accepts the title and falls back to the id when the title is missing", async () => {
    const onConfirm = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", deviceId: "dev_1", accessRole: "owner" },
      }),
      onConfirm,
    );
    const input = screen.getByLabelText("Confirm session title");
    await userEvent.type(input, "ses_target");
    const submit = screen.getByRole("button", { name: "Delete session" });
    expect(submit).not.toBeDisabled();
    await userEvent.click(submit);
    expect(onConfirm).toHaveBeenCalled();
  });

  it("accepts the title when the user types the full title", async () => {
    const onConfirm = vi.fn();
    renderModal(
      state({
        target: { id: "ses_target", title: "Target session", deviceId: "dev_1", accessRole: "owner" },
      }),
      onConfirm,
    );
    const input = screen.getByLabelText("Confirm session title");
    await userEvent.type(input, "Target session");
    const submit = screen.getByRole("button", { name: "Delete session" });
    await userEvent.click(submit);
    expect(onConfirm).toHaveBeenCalled();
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
