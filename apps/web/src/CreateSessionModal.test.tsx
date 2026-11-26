import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CreateSessionModal } from "./CreateSessionModal";

function renderModal(overrides: Partial<React.ComponentProps<typeof CreateSessionModal>> = {}) {
  const onCreate = vi.fn();
  const onClose = vi.fn();
  render(
    <MantineProvider>
      <CreateSessionModal
        opened
        projectLabel="/work/proj"
        onClose={onClose}
        onCreate={onCreate}
        {...overrides}
      />
    </MantineProvider>,
  );
  return { onCreate, onClose };
}

describe("CreateSessionModal", () => {
  it("creates a Pi session by default", async () => {
    const { onCreate } = renderModal();
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onCreate).toHaveBeenCalledWith("pi", "");
  });

  it("creates an Antigravity session with a title", async () => {
    const { onCreate } = renderModal();
    await userEvent.click(screen.getByLabelText(/Antigravity/));
    await userEvent.type(screen.getByLabelText("Title"), "Fix the build");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onCreate).toHaveBeenCalledWith("agy", "Fix the build");
  });

  it("disables Antigravity when the device does not report it", () => {
    renderModal({ availableBackends: ["pi"] });
    expect(screen.getByLabelText(/Antigravity/)).toBeDisabled();
    expect(
      screen.getByText(/Antigravity is not available on this device/),
    ).toBeInTheDocument();
  });
});
