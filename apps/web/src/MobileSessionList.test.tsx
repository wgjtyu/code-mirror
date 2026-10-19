import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSessionList } from "./MobileSessionList";

const intersectionObservers: MockIntersectionObserver[] = [];

class MockIntersectionObserver {
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(private readonly callback: IntersectionObserverCallback) {
    intersectionObservers.push(this);
  }

  trigger(isIntersecting: boolean) {
    this.callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
}

const baseProps = {
  activeDirectory: "/repo",
  devicePendingPermissions: [],
  devicePendingQuestions: [],
  loading: false,
  onLoadMessages: vi.fn(),
  onShareSession: vi.fn(),
  selectedDevice: {
    id: "dev_1",
    name: "Mac",
    online: true,
    revoked: false,
    createdAt: "",
  },
  selectedSessionId: "",
  sessionAccessRoles: {},
  sessions: [
    { id: "ses_1", title: "First session", updatedAt: "2026-06-22T00:00:00Z" },
    { id: "ses_2", title: "Second session", updatedAt: "2026-06-21T00:00:00Z" },
  ],
};

describe("MobileSessionList", () => {
  beforeEach(() => {
    intersectionObservers.length = 0;
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders session titles", () => {
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} />
      </MantineProvider>,
    );

    expect(screen.getByText("First session")).toBeInTheDocument();
    expect(screen.getByText("Second session")).toBeInTheDocument();
  });

  it("provides mobile preference actions and archived disclosure", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          archivedCount={1}
          onToggleArchived={vi.fn()}
          onPreferenceChange={vi.fn()}
        />
      </MantineProvider>,
    );
    expect(
      screen.getAllByRole("button", { name: /Star session/ }),
    ).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Archived sessions (1)" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("marks the selected session card", () => {
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} selectedSessionId="ses_1" />
      </MantineProvider>,
    );

    const activeCard = screen
      .getByText("First session")
      .closest("[data-session-key]");
    expect(activeCard).toHaveClass("active");
    const inactiveCard = screen
      .getByText("Second session")
      .closest("[data-session-key]");
    expect(inactiveCard).not.toHaveClass("active");
  });

  it("triggers onLoadMessages when clicking a session card", async () => {
    const onLoadMessages = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} onLoadMessages={onLoadMessages} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("First session"));
    expect(onLoadMessages).toHaveBeenCalledTimes(1);
    expect(onLoadMessages.mock.calls[0][0].id).toBe("ses_1");
  });

  it("triggers onShareSession when clicking share button without bubbling", async () => {
    const onLoadMessages = vi.fn();
    const onShareSession = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onLoadMessages={onLoadMessages}
          onShareSession={onShareSession}
          sessionAccessRoles={{ ses_1: "owner" }}
        />
      </MantineProvider>,
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Share session First session" }),
    );
    expect(onShareSession).toHaveBeenCalledTimes(1);
    expect(onLoadMessages).not.toHaveBeenCalled();
  });

  it("shows the new session button when onCreateSession is provided", async () => {
    const onCreateSession = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onCreateSession={onCreateSession}
          canCreateSession
        />
      </MantineProvider>,
    );

    const newButton = screen.getByRole("button", { name: "New session" });
    expect(newButton).toBeInTheDocument();
    expect(newButton).not.toBeDisabled();
    await userEvent.click(newButton);
    expect(onCreateSession).toHaveBeenCalledTimes(1);
  });

  it("disables new session button when user lacks operator access", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onCreateSession={vi.fn()}
          canCreateSession={false}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "New session" })).toBeDisabled();
  });

  it("loads more sessions when the bottom sentinel is visible", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    expect(intersectionObservers).toHaveLength(1);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("keeps the sentinel observer when the load-more callback identity changes", () => {
    const firstLoadMore = vi.fn();
    const secondLoadMore = vi.fn();
    const { rerender } = render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={firstLoadMore}
        />
      </MantineProvider>,
    );
    expect(intersectionObservers).toHaveLength(1);

    rerender(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={secondLoadMore}
        />
      </MantineProvider>,
    );

    // 回调换新引用不重建观察器，但触发时使用最新回调。
    expect(intersectionObservers).toHaveLength(1);
    intersectionObservers[0].trigger(true);
    expect(firstLoadMore).not.toHaveBeenCalled();
    expect(secondLoadMore).toHaveBeenCalledTimes(1);
  });

  it("does not request more than once while a load is pending", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    intersectionObservers[0].trigger(true);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("blocks the sentinel after one automatic attempt when the catalog is terminally incomplete", () => {
    const onLoadMoreSessions = vi.fn();
    const { rerender } = render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    intersectionObservers[0].trigger(true);
    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);

    rerender(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          incompleteActive
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    const observersAfterBlock = intersectionObservers.length;
    intersectionObservers[observersAfterBlock - 1].trigger(true);
    intersectionObservers[observersAfterBlock - 1].trigger(true);
    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("does not request more sessions while the active catalog is incomplete", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          incompleteActive
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).not.toHaveBeenCalled();
  });

  it("hides the archived load-more action while the archived catalog is incomplete", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          archivedExpanded
          hasOlderArchivedSessions
          incompleteArchived
          archivedSessions={[
            {
              id: "ses_archived",
              title: "Archived",
              preferenceState: "archived",
            },
          ]}
        />
      </MantineProvider>,
    );

    expect(
      screen.queryByRole("button", { name: "Load more archived sessions" }),
    ).not.toBeInTheDocument();
  });

  it("does not load more sessions while already loading", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          hasOlderSessions
          olderSessionsLoading
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).not.toHaveBeenCalled();
  });

  it("keeps the refresh indicator slot mounted as refreshing changes", () => {
    const { container, rerender } = render(<MantineProvider><MobileSessionList {...baseProps} /></MantineProvider>);
    const slot = container.querySelector(".refresh-indicator-slot");

    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing sessions")).not.toBeInTheDocument();

    rerender(<MantineProvider><MobileSessionList {...baseProps} refreshing /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "true");
    expect(slot).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByLabelText("Refreshing sessions")).toBeInTheDocument();

    rerender(<MantineProvider><MobileSessionList {...baseProps} /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing sessions")).not.toBeInTheDocument();
  });

  it("marks recently idle sessions", () => {
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} idleSessionIds={new Set(["ses_1"])} />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });

  it("keeps activity time in the title row for normal and archived sessions", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          sessions={[
            { ...baseProps.sessions[0], lastActivityTime: Date.now() },
          ]}
          archivedExpanded
          archivedSessions={[
            {
              id: "ses_archived",
              title: "Archived",
              lastActivityTime: Date.now(),
            },
          ]}
        />
      </MantineProvider>,
    );

    for (const activity of screen.getAllByLabelText(/Last activity/)) {
      expect(
        activity.closest(".mobile-session-title-group"),
      ).toBeInTheDocument();
    }
  });

  it("renders runtime status and suppresses the idle dot", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          idleSessionIds={new Set(["ses_1"])}
          sessionRuntimeStatuses={{ ses_1: "retry" }}
        />
      </MantineProvider>,
    );
    expect(screen.getByText("Retry")).toBeInTheDocument();
    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
  });

  it("shows a unified Needs input badge for sessions needing attention", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          devicePendingPermissions={[
            {
              id: "p1",
              deviceId: "dev_1",
              sessionID: "ses_1",
              projectPath: "/repo",
              title: "Read",
              createdAt: Date.now(),
            },
          ]}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("Needs input")).toBeInTheDocument();
    expect(screen.queryByText("1 input")).not.toBeInTheDocument();
  });

  it("does not show Needs input for pending permissions from another workspace with same session ID", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          devicePendingPermissions={[
            {
              id: "p1",
              deviceId: "dev_1",
              sessionID: "ses_1",
              projectPath: "/other-repo",
              title: "Read",
              createdAt: Date.now(),
            },
          ]}
        />
      </MantineProvider>,
    );

    expect(screen.queryByText("Needs input")).not.toBeInTheDocument();
  });

  it("does not show Needs input for pending permissions from another device with same session ID", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          devicePendingPermissions={[
            {
              id: "p1",
              deviceId: "dev_other",
              sessionID: "ses_1",
              projectPath: "/repo",
              title: "Read",
              createdAt: Date.now(),
            },
          ]}
        />
      </MantineProvider>,
    );

    expect(screen.queryByText("Needs input")).not.toBeInTheDocument();
  });

  it("renders empty state when there are no sessions", () => {
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} sessions={[]} />
      </MantineProvider>,
    );

    expect(screen.getByText("No sessions loaded")).toBeInTheDocument();
  });

  it("renders loading state", () => {
    render(
      <MantineProvider>
        <MobileSessionList {...baseProps} loading sessions={[]} />
      </MantineProvider>,
    );

    expect(screen.getByText("Loading sessions...")).toBeInTheDocument();
  });

  it("renders device online/offline badge", () => {
    const { rerender } = render(
      <MantineProvider>
        <MobileSessionList {...baseProps} />
      </MantineProvider>,
    );

    expect(screen.getByText("tunnel live")).toBeInTheDocument();

    rerender(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          selectedDevice={{ ...baseProps.selectedDevice, online: false }}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("waiting")).toBeInTheDocument();
  });

  it("renders and handles regeneration without selecting the card", async () => {
    const regenerate = vi.fn();
    const load = vi.fn();
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onLoadMessages={load}
          onRegenerateSessionTitle={regenerate}
          sessionAccessRoles={{ ses_1: "owner" }}
        />
      </MantineProvider>,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Regenerate session name for ses_1" }),
    );
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });

  it("hides regeneration for viewers", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onRegenerateSessionTitle={vi.fn()}
          sessionAccessRoles={{ ses_1: "viewer" }}
        />
      </MantineProvider>,
    );
    expect(
      screen.queryByRole("button", {
        name: "Regenerate session name for ses_1",
      }),
    ).not.toBeInTheDocument();
  });

  it("loads only the mobile session whose title is regenerating", () => {
    render(
      <MantineProvider>
        <MobileSessionList
          {...baseProps}
          onRegenerateSessionTitle={vi.fn()}
          sessionAccessRoles={{ ses_1: "owner", ses_2: "owner" }}
          regeneratingSessionIds={new Set(["ses_2"])}
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Regenerate session name for ses_2" }),
    ).toHaveAttribute("data-loading");
    expect(
      screen.getByRole("button", { name: "Regenerate session name for ses_1" }),
    ).not.toHaveAttribute("data-loading");
  });
});
