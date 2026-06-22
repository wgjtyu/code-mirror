import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { SessionList } from "./SessionList";

const baseProps = {
  activeDirectory: "/repo",
  devicePendingPermissions: [],
  devicePendingQuestions: [],
  loading: false,
  onLoadMessages: vi.fn(),
  onShareSession: vi.fn(),
  selectedDevice: { id: "dev_1", name: "Mac", online: true, revoked: false, createdAt: "" },
  selectedSessionId: "",
  sessionAccessRoles: {},
  sessions: [{ id: "ses_1", title: "First session", updatedAt: "2026-06-22T00:00:00Z" }],
};

describe("SessionList", () => {
  it("loads more sessions when scrolled near the bottom", () => {
    const onLoadMoreSessions = vi.fn();
    const { container } = render(
      <MantineProvider>
        <SessionList {...baseProps} hasOlderSessions onLoadMoreSessions={onLoadMoreSessions} />
      </MantineProvider>,
    );

    expect(screen.getByText("First session")).toBeInTheDocument();
    const viewport = container.querySelector(".mantine-ScrollArea-viewport") as HTMLElement;
    expect(viewport).toBeTruthy();
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 520 });
    fireEvent.scroll(viewport);

    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("does not load more sessions while already loading", () => {
    const onLoadMoreSessions = vi.fn();
    const { container } = render(
      <MantineProvider>
        <SessionList {...baseProps} hasOlderSessions olderSessionsLoading onLoadMoreSessions={onLoadMoreSessions} />
      </MantineProvider>,
    );

    const viewport = container.querySelector(".mantine-ScrollArea-viewport") as HTMLElement;
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 520 });
    fireEvent.scroll(viewport);

    expect(onLoadMoreSessions).not.toHaveBeenCalled();
  });
});
