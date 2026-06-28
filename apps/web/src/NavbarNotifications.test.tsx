import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { NavbarNotificationsPopover } from "./NavbarNotifications";

describe("NavbarNotificationsPopover", () => {
  it("shows the local notification count and history", async () => {
    const onClear = vi.fn();
    render(
      <MantineProvider>
        <NavbarNotificationsPopover
          notifications={[{ id: "n_1", title: "opencode task completed", message: "Build flow is idle.", color: "green", createdAt: 1 }]}
          onClear={onClear}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Notifications (1)" }));

    expect(await screen.findByText("opencode task completed")).toBeInTheDocument();
    expect(screen.getByText("Build flow is idle.")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Clear"));

    expect(onClear).toHaveBeenCalledOnce();
  });
});
