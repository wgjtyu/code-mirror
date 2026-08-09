import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionList } from "./SessionList";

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
  ],
};

describe("SessionList", () => {
  beforeEach(() => {
    intersectionObservers.length = 0;
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the selected device by default and accepts a custom title", () => {
    const { rerender } = render(
      <MantineProvider>
        <SessionList {...baseProps} />
      </MantineProvider>,
    );
    expect(screen.getByRole("heading", { name: "Mac" })).toBeInTheDocument();

    rerender(
      <MantineProvider>
        <SessionList {...baseProps} title="app" />
      </MantineProvider>,
    );
    expect(screen.getByRole("heading", { name: "app" })).toBeInTheDocument();
  });

  it("loads more sessions when the bottom sentinel is visible", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          hasOlderSessions
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    expect(screen.getByText("First session")).toBeInTheDocument();
    expect(intersectionObservers).toHaveLength(1);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("does not request more than once while a load is pending", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList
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
        <SessionList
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
        <SessionList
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
        <SessionList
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
        <SessionList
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

  it("still shows the archived load-more action when the archived catalog is complete", () => {
    const onLoadMoreArchivedSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          archivedExpanded
          hasOlderArchivedSessions
          onLoadMoreArchivedSessions={onLoadMoreArchivedSessions}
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
      screen.getByRole("button", { name: "Load more archived sessions" }),
    ).toBeInTheDocument();
  });

  it("does not load more sessions while already loading", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          hasOlderSessions
          olderSessionsLoading
          onLoadMoreSessions={onLoadMoreSessions}
        />
      </MantineProvider>,
    );

    expect(intersectionObservers).toHaveLength(1);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).not.toHaveBeenCalled();
  });

  it("keeps the refresh indicator slot mounted as refreshing changes", () => {
    const { container, rerender } = render(<MantineProvider><SessionList {...baseProps} /></MantineProvider>);
    const slot = container.querySelector(".refresh-indicator-slot");

    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing sessions")).not.toBeInTheDocument();

    rerender(<MantineProvider><SessionList {...baseProps} refreshing /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "true");
    expect(slot).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByLabelText("Refreshing sessions")).toBeInTheDocument();

    rerender(<MantineProvider><SessionList {...baseProps} /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing sessions")).not.toBeInTheDocument();
    expect(screen.getByText("First session")).toBeInTheDocument();
  });

  it("shows a Needs input badge for sessions with matching pending permission", () => {
    render(
      <MantineProvider>
        <SessionList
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
  });

  it("does not show Needs input for pending permission from another workspace with same session ID", () => {
    render(
      <MantineProvider>
        <SessionList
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

  it("does not show Needs input for pending permission from another device with same session ID", () => {
    render(
      <MantineProvider>
        <SessionList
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

  it("renders timestamps, preference controls, and archived disclosure", async () => {
    const onPreferenceChange = vi.fn();
    const onToggleArchived = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          sessions={[
            {
              ...baseProps.sessions[0],
              lastActivityTime: new Date(2026, 5, 22, 9, 30).getTime(),
              preferenceState: "starred",
            },
          ]}
          archivedCount={1}
          archivedSessions={[
            {
              id: "ses_archived",
              title: "Archived",
              preferenceState: "archived",
            },
          ]}
          onPreferenceChange={onPreferenceChange}
          onToggleArchived={onToggleArchived}
        />
      </MantineProvider>,
    );
    expect(screen.getByRole("button", { name: "Unstar session First session" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText(/Last activity/)).toHaveAttribute("datetime");
    const disclosure = screen.getByRole("button", {
      name: "Archived sessions (1)",
    });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(disclosure);
    expect(onToggleArchived).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Unstar session First session" }));
    expect(onPreferenceChange).toHaveBeenCalledWith(
      expect.objectContaining({ preferenceState: "starred" }),
      "normal",
    );
  });

  it("keeps activity time in the title row for normal and archived sessions", () => {
    render(
      <MantineProvider>
        <SessionList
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
      expect(activity.closest(".session-card-title-group")).toBeInTheDocument();
    }
  });

  it("marks recently idle sessions", () => {
    render(
      <MantineProvider>
        <SessionList {...baseProps} idleSessionIds={new Set(["ses_1"])} />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });

  it("consumes runtime status and suppresses the idle dot", () => {
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          idleSessionIds={new Set(["ses_1"])}
          sessionRuntimeStatuses={{ ses_1: "busy" }}
        />
      </MantineProvider>,
    );
    expect(screen.getByText("Busy")).toBeInTheDocument();
    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
  });

  it("does not render Busy when runtimeStatusVisible is false (empty runtime statuses map)", () => {
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          idleSessionIds={new Set(["ses_1"])}
          sessionRuntimeStatuses={{}}
        />
      </MantineProvider>,
    );
    expect(screen.queryByText("Busy")).not.toBeInTheDocument();
    expect(screen.queryByText("Retry")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Recently idle")).toBeInTheDocument();
  });

  it("triggers onLoadMessages when clicking session main button", async () => {
    const onLoadMessages = vi.fn();
    const onShareSession = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          onLoadMessages={onLoadMessages}
          onShareSession={onShareSession}
          sessionAccessRoles={{ ses_1: "owner" }}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByText("First session"));
    expect(onLoadMessages).toHaveBeenCalledTimes(1);
    expect(onLoadMessages.mock.calls[0][0].id).toBe("ses_1");
    expect(onShareSession).not.toHaveBeenCalled();
  });

  it("triggers onShareSession when clicking share button without bubbling", async () => {
    const onLoadMessages = vi.fn();
    const onShareSession = vi.fn();
    render(
      <MantineProvider>
        <SessionList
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

  it("triggers onLoadMessages on Enter key press on main button", async () => {
    const onLoadMessages = vi.fn();
    render(
      <MantineProvider>
        <SessionList {...baseProps} onLoadMessages={onLoadMessages} />
      </MantineProvider>,
    );

    const button = screen.getByText("First session").closest("button");
    expect(button).toBeTruthy();
    button!.focus();
    await userEvent.keyboard("{Enter}");
    expect(onLoadMessages).toHaveBeenCalledTimes(1);
  });

  it("shows regeneration only to operators and does not bubble", async () => {
    const regenerate = vi.fn();
    const load = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          onLoadMessages={load}
          onRegenerateSessionTitle={regenerate}
          sessionAccessRoles={{ ses_1: "operator" }}
        />
      </MantineProvider>,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Regenerate session name for ses_1" }),
    );
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
  });

  it("hides regeneration for viewers and loads only the requested session", async () => {
    const regenerate = vi.fn();
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          onRegenerateSessionTitle={regenerate}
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

  it("shows loading only for the regenerating session", () => {
    render(
      <MantineProvider>
        <SessionList
          {...baseProps}
          sessions={[...baseProps.sessions, { id: "ses_2", title: "Second" }]}
          onRegenerateSessionTitle={vi.fn()}
          sessionAccessRoles={{ ses_1: "owner", ses_2: "owner" }}
          regeneratingSessionIds={new Set(["ses_1"])}
        />
      </MantineProvider>,
    );
    expect(
      screen.getByRole("button", { name: "Regenerate session name for ses_1" }),
    ).toHaveAttribute("data-loading");
    expect(
      screen.getByRole("button", { name: "Regenerate session name for ses_2" }),
    ).not.toHaveAttribute("data-loading");
  });

  it("renders an accessible optional back action", async () => {
    const onBack = vi.fn();
    render(
      <MantineProvider>
        <SessionList {...baseProps} onBack={onBack} />
      </MantineProvider>,
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Back to projects" }),
    );
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("does not render the back action without a callback", () => {
    render(
      <MantineProvider>
        <SessionList {...baseProps} />
      </MantineProvider>,
    );
    expect(
      screen.queryByRole("button", { name: "Back to projects" }),
    ).not.toBeInTheDocument();
  });
});
