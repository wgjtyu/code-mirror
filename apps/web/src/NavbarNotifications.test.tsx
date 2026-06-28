import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { NavbarNotificationsPopover } from "./NavbarNotifications";

describe("NavbarNotificationsPopover", () => {
  it("shows the local notification count and history", async () => {
    const onClear = vi.fn();
    const onOpen = vi.fn();
    render(
      <MantineProvider>
        <NavbarNotificationsPopover
          notifications={[{ id: "n_1", title: "opencode task completed", message: "Build flow is idle.", color: "green", createdAt: 1 }]}
          unreadCount={1}
          onClear={onClear}
          onOpen={onOpen}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Notifications (1)" }));

    expect(onOpen).toHaveBeenCalledOnce();
    expect(await screen.findByText("opencode task completed")).toBeInTheDocument();
    expect(screen.getByText("Build flow is idle.")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Clear"));

    expect(onClear).toHaveBeenCalledOnce();
  });

  it("falls back to total history count when there are no unread notifications", () => {
    render(
      <MantineProvider>
        <NavbarNotificationsPopover
          notifications={[
            { id: "n_1", title: "First", message: "One", createdAt: 1 },
            { id: "n_2", title: "Second", message: "Two", createdAt: 2 },
          ]}
          unreadCount={0}
          onClear={vi.fn()}
          onOpen={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Notifications (2)" })).toBeInTheDocument();
  });
});
