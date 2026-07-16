import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { FormEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import { ResourceGrant } from "./api";
import { ResourceShareModal, ShareTarget } from "./ResourceShareModal";
import { MobileOverlayProvider } from "./useMobileOverlayHistory";

const target: ShareTarget = { resourceType: "session", resourceId: "ses_1", name: "Owned session" };

const shares: ResourceGrant[] = [
  { id: "sh_1", userId: "usr_alice", username: "alice", userEmail: "alice@example.com", role: "viewer" } as ResourceGrant,
  { id: "sh_2", userId: "usr_bob", username: "bob", userEmail: "bob@example.com", role: "operator" } as ResourceGrant,
];

function renderShare(isMobile: boolean, initialShares = shares) {
  const onDeleteShare = vi.fn();
  const onRoleChange = vi.fn();
  const onUpdateShareRole = vi.fn();
  const onUserChange = vi.fn();
  const onSubmit = vi.fn((event: FormEvent) => event.preventDefault());
  render(
    <MantineProvider>
      <MobileOverlayProvider isMobile={isMobile}>
        <ResourceShareModal
          busy={false}
          error=""
          onClose={vi.fn()}
          onDeleteShare={onDeleteShare}
          onRoleChange={onRoleChange}
          onSubmit={onSubmit}
          onUpdateShareRole={onUpdateShareRole}
          onUserChange={onUserChange}
          opened
          role="viewer"
          shares={initialShares}
          target={target}
          user=""
        />
      </MobileOverlayProvider>
    </MantineProvider>,
  );
  return { onDeleteShare, onRoleChange, onUpdateShareRole, onUserChange, onSubmit };
}

describe("ResourceShareModal", () => {
  it("renders desktop table of shares", () => {
    renderShare(false);
    expect(screen.getByText("Share Owned session")).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "User" })).toBeInTheDocument();
  });

  it("renders invite form with submit button", () => {
    renderShare(false);
    expect(screen.getByRole("button", { name: "Share session" })).toBeInTheDocument();
  });

  it("calls update role when role select changes in table", async () => {
    const { onUpdateShareRole } = renderShare(false);
    const aliceSelect = screen.getByRole("combobox", { name: "Role for alice" });
    await userEvent.selectOptions(aliceSelect, "operator");
    expect(onUpdateShareRole).toHaveBeenCalledWith("sh_1", "operator");
  });

  it("calls delete when Remove is clicked", async () => {
    const { onDeleteShare } = renderShare(false);
    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    await userEvent.click(removeButtons[0]);
    expect(onDeleteShare).toHaveBeenCalledWith("sh_1");
  });

  it("provides close button with correct aria-label", () => {
    renderShare(false);
    expect(screen.getByRole("button", { name: "Close share dialog" })).toBeInTheDocument();
  });

  describe("mobile layout", () => {
    it("renders vertical cards instead of table", () => {
      renderShare(true);
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      expect(document.querySelector(".resource-share-mobile-list")).toBeInTheDocument();
      expect(document.querySelectorAll(".resource-share-mobile-card").length).toBe(2);
    });

    it("renders username and secondary info inside card", () => {
      renderShare(true);
      expect(screen.getByText("alice")).toBeInTheDocument();
      expect(screen.getByText("alice@example.com")).toBeInTheDocument();
      expect(screen.getByText("bob")).toBeInTheDocument();
    });

    it("renders full-width role select per card (not compressed)", () => {
      renderShare(true);
      const selects = screen.getAllByRole("combobox");
      expect(selects.length).toBeGreaterThanOrEqual(2);
      const roleSelect = screen.getByRole("combobox", { name: "Role for alice" });
      expect(roleSelect).toBeInTheDocument();
      expect(roleSelect.closest(".resource-share-mobile-role")).not.toBeNull();
    });

    it("calls update role when native select changes in mobile card", async () => {
      const { onUpdateShareRole } = renderShare(true);
      const roleSelect = screen.getByRole("combobox", { name: "Role for alice" });
      await userEvent.selectOptions(roleSelect, "operator");
      expect(onUpdateShareRole).toHaveBeenCalledWith("sh_1", "operator");
    });

    it("renders Remove buttons per card and triggers delete", async () => {
      const { onDeleteShare } = renderShare(true);
      const removeButtons = screen.getAllByRole("button", { name: "Remove" });
      expect(removeButtons.length).toBe(2);
      await userEvent.click(removeButtons[1]);
      expect(onDeleteShare).toHaveBeenCalledWith("sh_2");
    });

    it("shows empty state when no shares on mobile", () => {
      renderShare(true, []);
      expect(screen.getByText("No users have access yet.")).toBeInTheDocument();
      expect(document.querySelectorAll(".resource-share-mobile-card").length).toBe(0);
    });
  });
});
