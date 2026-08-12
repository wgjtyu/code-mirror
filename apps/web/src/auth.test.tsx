import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { AuthProvider, RequireAdmin, useAuth } from "./auth";
import { unauthorizedEventName } from "./api";
import * as directTransport from "./directTransport";
import {
  createAttachmentDraftToken,
  getPromptAttachmentDraftStats,
  resetPromptAttachmentDraftStateForTests,
  writePromptAttachmentDraft,
} from "./promptAttachmentDraftDb";

beforeEach(() => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  resetPromptAttachmentDraftStateForTests();
});

afterEach(() => {
  resetPromptAttachmentDraftStateForTests();
  vi.restoreAllMocks();
});

describe("AuthProvider", () => {
  it("loads the current user once on startup", async () => {
    const fetchMock = mockFetch([{ path: "/api/me", body: user("admin", "admin") }]);

    renderAuth(<AuthStatus />);

    expect(await screen.findByText("authenticated:admin")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestPath(fetchMock.mock.calls[0][0])).toBe("/api/me");
  });

  it("signs in and updates the shared current user", async () => {
    mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      { path: "/api/auth/login", body: { ok: true } },
      { path: "/api/me", body: user("alice", "member") },
    ]);

    renderAuth(<SignInProbe />);

    expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText("authenticated:alice")).toBeInTheDocument();
  });

  it("signs out and moves back to anonymous", async () => {
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/auth/logout", body: { ok: true } },
    ]);

    renderAuth(<HandledSignOutProbe />);

    expect(await screen.findByText("authenticated:admin")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));

    expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
  });

  it("closes direct transports even when logout fails", async () => {
    const close = vi.spyOn(directTransport, "closeAllDirectTransports");
    mockFetch([
      { path: "/api/me", body: user("admin", "admin") },
      { path: "/api/auth/logout", status: 500, body: { error: { message: "logout failed" } } },
    ]);
    renderAuth(<HandledSignOutProbe />);
    expect(await screen.findByText("authenticated:admin")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
    expect(close).toHaveBeenCalled();
  });

  it("cold-start 401 dispatches unauthorized event and clears durable attachment drafts", async () => {
    const file = new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" });
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", createAttachmentDraftToken());
    const statsBefore = await getPromptAttachmentDraftStats();
    expect(statsBefore.sessionCount).toBe(1);

    const eventSpy = vi.fn();
    window.addEventListener(unauthorizedEventName, eventSpy);

    mockFetch([
      { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
    ]);

    renderAuth(<AuthStatus />);

    expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
    expect(eventSpy).toHaveBeenCalledTimes(1);

    await waitFor(async () => {
      const stats = await getPromptAttachmentDraftStats();
      expect(stats.sessionCount).toBe(0);
    });

    window.removeEventListener(unauthorizedEventName, eventSpy);
  });

  it("handles attachment-draft clear rejection without unhandled rejection on 401", async () => {
    const file = new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" });
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", createAttachmentDraftToken());

    const modulePromise = import("./promptAttachmentDraftDb");
    const original = (await modulePromise).clearAllPromptAttachmentDrafts;
    const rejection = new Error("IDB write failed");
    const spy = vi
      .spyOn(await modulePromise, "clearAllPromptAttachmentDrafts")
      .mockImplementation(() => Promise.reject(rejection));
    const unhandled = vi.fn();
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandled(event.reason);
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    try {
      mockFetch([
        { path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } },
      ]);
      renderAuth(<AuthStatus />);

      expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
      // Allow microtasks to flush so any unhandled rejection would surface.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
      spy.mockRestore();
      void original;
    }
  });

  it("transient bootstrap failure does not dispatch unauthorized event and preserves durable drafts", async () => {
    const file = new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" });
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", createAttachmentDraftToken());

    const eventSpy = vi.fn();
    window.addEventListener(unauthorizedEventName, eventSpy);

    mockFetch([
      { path: "/api/me", status: 500, body: { error: { message: "internal error" } } },
    ]);

    renderAuth(<AuthStatus />);

    expect(await screen.findByText("anonymous:none")).toBeInTheDocument();
    expect(eventSpy).not.toHaveBeenCalled();

    const stats = await getPromptAttachmentDraftStats();
    expect(stats.sessionCount).toBe(1);

    window.removeEventListener(unauthorizedEventName, eventSpy);
  });
});

describe("RequireAdmin", () => {
  it("requires sign in for anonymous users", async () => {
    mockFetch([{ path: "/api/me", status: 401, body: { error: { message: "unauthorized" } } }]);

    renderAuth(<RequireAdmin><div>admin panel</div></RequireAdmin>);

    expect(await screen.findByText("Sign in required")).toBeInTheDocument();
    expect(screen.queryByText("admin panel")).not.toBeInTheDocument();
  });

  it("blocks non-admin users", async () => {
    mockFetch([{ path: "/api/me", body: user("alice", "member") }]);

    renderAuth(<RequireAdmin><div>admin panel</div></RequireAdmin>);

    expect(await screen.findByText("Admin access required")).toBeInTheDocument();
    expect(screen.queryByText("admin panel")).not.toBeInTheDocument();
  });

  it("renders children for admin users", async () => {
    mockFetch([{ path: "/api/me", body: user("root", "admin") }]);

    renderAuth(<RequireAdmin><div>admin panel</div></RequireAdmin>);

    expect(await screen.findByText("admin panel")).toBeInTheDocument();
  });
});

function AuthStatus() {
  const { auth, currentUser } = useAuth();
  return <div>{auth}:{currentUser?.username || "none"}</div>;
}

function SignInProbe() {
  const { auth, currentUser, signIn } = useAuth();
  return (
    <>
      <div>{auth}:{currentUser?.username || "none"}</div>
      <button onClick={() => void signIn("alice", "password")}>Sign in</button>
    </>
  );
}

function SignOutProbe() {
  const { auth, currentUser, signOut } = useAuth();
  return (
    <>
      <div>{auth}:{currentUser?.username || "none"}</div>
      <button onClick={() => void signOut()}>Sign out</button>
    </>
  );
}

function HandledSignOutProbe() {
  const { auth, currentUser, signOut } = useAuth();
  return (
    <>
      <div>{auth}:{currentUser?.username || "none"}</div>
      <button onClick={() => void signOut().catch(() => undefined)}>Sign out</button>
    </>
  );
}

function renderAuth(children: React.ReactNode) {
  return render(
    <MantineProvider>
      <MemoryRouter>
        <AuthProvider>{children}</AuthProvider>
      </MemoryRouter>
    </MantineProvider>,
  );
}

function mockFetch(responses: Array<{ path: string; status?: number; body: unknown }>) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const next = queue.shift();
    if (!next) throw new Error(`unexpected request: ${requestPath(input)}`);
    expect(requestPath(input)).toBe(next.path);
    return new Response(JSON.stringify(next.body), {
      status: next.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function requestPath(input: RequestInfo | URL) {
  return input instanceof Request ? new URL(input.url).pathname : new URL(String(input), window.location.origin).pathname;
}

function user(username: string, role: string) {
  return { id: `usr_${username}`, username, role, disabled: false };
}
