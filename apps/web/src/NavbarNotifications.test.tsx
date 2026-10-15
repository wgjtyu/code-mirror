import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavbarNotificationsContent, NavbarNotificationsPopover } from "./NavbarNotifications";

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
          onDeleteNotification={vi.fn()}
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
          onDeleteNotification={vi.fn()}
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
          onDeleteNotification={vi.fn()}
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

  it("deletes a target notification without opening it or closing the popover", async () => {
    const onDeleteNotification = vi.fn();
    const onOpenNotification = vi.fn();
    const notifications = [
      { id: "n_1", title: "Target", message: "Open me", createdAt: 1, target: { projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" } },
      { id: "n_2", title: "Other", message: "Still here", createdAt: 2 },
    ];
    function Harness() {
      const [items, setItems] = useState(notifications);
      return (
        <NavbarNotificationsPopover
          notifications={items}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={(id) => {
            onDeleteNotification(id);
            setItems((current) => current.filter((item) => item.id !== id));
          }}
          onOpen={vi.fn()}
          onOpenNotification={onOpenNotification}
        />
      );
    }
    render(
      <MantineProvider>
        <Harness />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Notifications (2)" }));
    await userEvent.click(await screen.findByLabelText("Delete notification: Target"));

    expect(onDeleteNotification).toHaveBeenCalledWith("n_1");
    expect(onOpenNotification).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("Target")).not.toBeInTheDocument());
    expect(screen.getByText("Other")).toBeInTheDocument();
  });
});

describe("NavbarNotificationsContent session names", () => {
  it("shows the latest session name resolved by session id instead of the frozen name", () => {
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={[
            {
              id: "n_1",
              title: "app / Session ses_abcd...mnop is idle",
              message: "",
              color: "green",
              sourceKey: "task:watch_1",
              createdAt: 1,
              target: { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1" },
            },
            {
              id: "n_2",
              title: "opencode needs approval",
              message: "app / Session ses_abcd...mnop: Edit needs approval.",
              color: "orange",
              sourceKey: "opencode:key_2",
              createdAt: 2,
              target: { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" },
            },
          ]}
          unreadCount={2}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
          displayContext={{
            sessionTitles: { "dev_1:ses_1": "Build checkout flow" },
            pendingPermissions: [{
              id: "perm_1",
              deviceId: "dev_1",
              projectPath: "/workspace/app",
              sessionID: "ses_1",
              messageID: "msg_1",
              title: "Bash",
              createdAt: 1,
            }],
          }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("app / Build checkout flow is idle")).toBeInTheDocument();
    expect(screen.getByText("app / Build checkout flow: Bash needs approval.")).toBeInTheDocument();
    expect(screen.queryByText(/ses_abcd/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete notification: app / Build checkout flow is idle" })).toBeInTheDocument();
  });

  it("keeps the frozen text when no latest session name is available", () => {
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={[
            {
              id: "n_1",
              title: "app / Old name is idle",
              message: "",
              color: "green",
              sourceKey: "task:watch_1",
              createdAt: 1,
              target: { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1" },
            },
          ]}
          unreadCount={1}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
        />
      </MantineProvider>,
    );

    expect(screen.getByText("app / Old name is idle")).toBeInTheDocument();
  });
});

describe("NavbarNotificationsContent pagination", () => {
  afterEach(() => vi.useRealTimers());

  function manyNotifications(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      id: `n_${i}`,
      title: `Notification ${i}`,
      message: `Message ${i}`,
      createdAt: count - i,
      color: i === count - 2 ? "orange" : undefined,
    }));
  }

  it("shows only 50 notifications initially with a Load more button", () => {
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={manyNotifications(120)}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Notifications (120)")).toBeInTheDocument();
    expect(screen.getByText("Notification 0")).toBeInTheDocument();
    expect(screen.queryByText("Notification 60")).not.toBeInTheDocument();
    expect(screen.getByText("Load more (69 remaining)")).toBeInTheDocument();
  });

  it("loads 50 more notifications when Load more is clicked", async () => {
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={manyNotifications(120)}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("Load more (69 remaining)"));
    expect(screen.getByText("Notification 99")).toBeInTheDocument();
    expect(screen.getByText("Load more (19 remaining)")).toBeInTheDocument();
  });

  it("always shows priority (orange) notifications even when beyond page size", () => {
    const notifications = manyNotifications(120);
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={notifications}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Notification 118")).toBeInTheDocument();
  });

  it("does not show Load more when all items are visible", () => {
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={manyNotifications(30)}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
          showHeader
        />
      </MantineProvider>,
    );

    expect(screen.queryByText(/Load more/)).not.toBeInTheDocument();
  });

  it("renders notification history timestamps using the calendar progression", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 6, 15, 12, 0, 0));
    const today = new Date(2026, 6, 15, 9, 8, 0).getTime();
    const yesterday = new Date(2026, 6, 14, 23, 59, 0).getTime();
    const dayBefore = new Date(2026, 6, 13, 1, 2, 0).getTime();
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={[
            { id: "n_today", title: "Today note", message: "", createdAt: today },
            { id: "n_yesterday", title: "Yesterday note", message: "", createdAt: yesterday },
            { id: "n_daybefore", title: "Day before note", message: "", createdAt: dayBefore },
          ]}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("09:08")).toBeInTheDocument();
    expect(screen.getByText("昨天 23:59")).toBeInTheDocument();
    expect(screen.getByText("前天 01:02")).toBeInTheDocument();
  });

  it("wraps long notification titles and messages without truncating them", () => {
    const title = "very-long-notification-title-without-any-spaces-that-must-wrap";
    const message = "very-long-notification-message-without-any-spaces-that-must-wrap";
    render(
      <MantineProvider>
        <NavbarNotificationsContent
          notifications={[{ id: "n_1", title, message, createdAt: 1 }]}
          unreadCount={0}
          onClear={vi.fn()}
          onDeleteNotification={vi.fn()}
          onOpen={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(screen.getByText(title)).not.toHaveAttribute("data-truncate");
    expect(screen.getByText(message)).not.toHaveAttribute("data-truncate");
    expect(screen.getByRole("button", { name: `Delete notification: ${title}` })).toBeInTheDocument();
  });
});
