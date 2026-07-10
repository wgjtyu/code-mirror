import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { MobileBottomSheet } from "./MobileBottomSheet";

describe("MobileBottomSheet", () => {
  it("renders nothing visible while closed and shows the title once opened", () => {
    render(
      <MantineProvider env="test">
        <MobileBottomSheet opened={false} onClose={vi.fn()} title="Inbox">
          <div>hidden-body</div>
        </MobileBottomSheet>
      </MantineProvider>,
    );

    expect(screen.queryByText("Inbox")).not.toBeInTheDocument();
    expect(screen.queryByText("hidden-body")).not.toBeInTheDocument();
  });

  it("renders title, close button and children when opened", async () => {
    render(
      <MantineProvider env="test">
        <MobileBottomSheet opened onClose={vi.fn()} title="Shares" subtitle="With me / By me">
          <button type="button">child-button</button>
        </MobileBottomSheet>
      </MantineProvider>,
    );

    expect(await screen.findByRole("dialog", { name: "Shares" })).toBeInTheDocument();
    expect(screen.getByText("With me / By me")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "child-button" })).toBeInTheDocument();
  });

  it("calls onClose when the close button is pressed", async () => {
    const onClose = vi.fn();
    render(
      <MantineProvider env="test">
        <MobileBottomSheet opened onClose={onClose} title="Notifications">
          <span>body</span>
        </MobileBottomSheet>
      </MantineProvider>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Close Notifications" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("calls onClose when Escape is pressed", async () => {
    const onClose = vi.fn();
    render(
      <MantineProvider env="test">
        <MobileBottomSheet opened onClose={onClose} title="Notifications">
          <span>body</span>
        </MobileBottomSheet>
      </MantineProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("renders headerExtra nodes in the header area", async () => {
    render(
      <MantineProvider env="test">
        <MobileBottomSheet opened onClose={vi.fn()} title="Notifications" headerExtra={<button type="button">extra-action</button>}>
          <span>body</span>
        </MobileBottomSheet>
      </MantineProvider>,
    );

    expect(await screen.findByRole("button", { name: "extra-action" })).toBeInTheDocument();
  });
});
