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
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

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
  beforeEach(() => {
    intersectionObservers.length = 0;
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads more sessions when the bottom sentinel is visible", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList {...baseProps} hasOlderSessions onLoadMoreSessions={onLoadMoreSessions} />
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
        <SessionList {...baseProps} hasOlderSessions onLoadMoreSessions={onLoadMoreSessions} />
      </MantineProvider>,
    );

    intersectionObservers[0].trigger(true);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("does not load more sessions while already loading", () => {
    const onLoadMoreSessions = vi.fn();
    render(
      <MantineProvider>
        <SessionList {...baseProps} hasOlderSessions olderSessionsLoading onLoadMoreSessions={onLoadMoreSessions} />
      </MantineProvider>,
    );

    expect(intersectionObservers).toHaveLength(1);
    intersectionObservers[0].trigger(true);

    expect(onLoadMoreSessions).not.toHaveBeenCalled();
  });

  it("shows a linear indicator while refreshing cached sessions", () => {
    render(
      <MantineProvider>
        <SessionList {...baseProps} refreshing />
      </MantineProvider>,
    );

    expect(screen.getByLabelText("Refreshing sessions")).toBeInTheDocument();
    expect(screen.getByText("First session")).toBeInTheDocument();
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
        <SessionList {...baseProps} idleSessionIds={new Set(["ses_1"])} sessionRuntimeStatuses={{ ses_1: "busy" }} />
      </MantineProvider>,
    );
    expect(screen.getByText("Busy")).toBeInTheDocument();
    expect(screen.queryByLabelText("Recently idle")).not.toBeInTheDocument();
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

    await userEvent.click(screen.getByRole("button", { name: "Share session First session" }));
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
});
