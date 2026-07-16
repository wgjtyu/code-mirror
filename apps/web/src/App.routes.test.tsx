import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

const authenticatedMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [] } },
];

describe("Standalone route pages", () => {
  it("renders the Inbox page at /inbox directly with back button", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Page navigation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByText("No pending interactions")).toBeInTheDocument();
  });

  it("renders the Shares page at /shares directly", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/shares");

    expect(await screen.findByRole("heading", { name: "Shares", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No shared resources")).toBeInTheDocument();
  });

  it("renders the Notifications page at /notifications directly", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/notifications");

    expect(await screen.findByRole("heading", { name: "Notifications", level: 1 })).toBeInTheDocument();
    expect(screen.getByText("No notifications yet")).toBeInTheDocument();
  });

  it("renders the index page at / (main console)", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/");

    expect(await screen.findByText("alice")).toBeInTheDocument();
  });

  it("renders inbox/shares/notifications content in main semantic element", async () => {
    mockFetch([...authenticatedMocks]);
    renderApp("/inbox");

    await screen.findByRole("heading", { name: "Inbox", level: 1 });
    expect(screen.getByRole("main")).toBeInTheDocument();
  });
});
