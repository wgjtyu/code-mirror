import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
          notifications={[{ id: "n_1", title: "app / Build flow is idle", message: "", color: "green", createdAt: 1 }]}
          unreadCount={1}
          onClear={onClear}
          onOpen={onOpen}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Notifications (1)" }));

    expect(onOpen).toHaveBeenCalledOnce();
    expect(await screen.findByText("app / Build flow is idle")).toBeInTheDocument();
    expect(screen.queryByText("green")).not.toBeInTheDocument();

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

  it("opens notification targets when a history card is clicked", async () => {
    const onOpenNotification = vi.fn();
    render(
      <MantineProvider>
        <NavbarNotificationsPopover
          notifications={[{ id: "n_1", title: "Target", message: "Open me", createdAt: 1, target: { projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" } }]}
          unreadCount={0}
          onClear={vi.fn()}
          onOpen={vi.fn()}
          onOpenNotification={onOpenNotification}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Notifications (1)" }));
    await userEvent.click(await screen.findByText("Target"));

    expect(onOpenNotification).toHaveBeenCalledWith(expect.objectContaining({ id: "n_1" }));
    await waitFor(() => expect(screen.queryByText("Target")).not.toBeInTheDocument());
  });
});
