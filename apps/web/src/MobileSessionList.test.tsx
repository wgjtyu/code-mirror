import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSessionList } from "./MobileSessionList";

class MockIntersectionObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  unobserve = vi.fn();

  constructor(_callback: IntersectionObserverCallback) {}
}

const sessions = [
  { id: "ses_1", title: "First session", updatedAt: "2026-06-22T00:00:00Z" },
  { id: "ses_2", title: "Second session", updatedAt: "2026-06-21T00:00:00Z" },
];

const baseProps = {
  activeDirectory: "/repo",
  devicePendingPiApprovals: [],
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
  sessions,
};

function renderList(props: Partial<Parameters<typeof MobileSessionList>[0]> = {}) {
  return render(
    <MantineProvider>
      <MobileSessionList {...baseProps} {...props} />
    </MantineProvider>,
  );
}

function firstSessionCard() {
  return screen.getByText("First session").closest(".session-card") as HTMLElement;
}

async function openSessionMenu(name: string) {
  await userEvent.click(
    screen.getByRole("button", { name: `Session menu for ${name}` }),
  );
  return waitFor(() => {
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    expect(items.length).toBeGreaterThan(0);
    return items;
  });
}

describe("MobileSessionList", () => {
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the desktop session card markup", () => {
    renderList();

    const card = firstSessionCard();
    expect(card).toHaveClass("select-card");
    expect(card).toHaveClass("session-card");
    expect(
      within(card).getByLabelText("Copy session ID ses_1"),
    ).toHaveClass("session-card-id");
  });

  it("renders the desktop card actions", async () => {
    const onLoadMessages = vi.fn();
    const onPreferenceChange = vi.fn();
    const onDeleteSession = vi.fn();
    const onShareSession = vi.fn();
    const onRegenerateSessionTitle = vi.fn();
    renderList({
      onDeleteSession,
      onLoadMessages,
      onPreferenceChange,
      onRegenerateSessionTitle,
      onShareSession,
      sessionAccessRoles: { ses_1: "owner" },
    });

    const card = firstSessionCard();
    expect(
      within(card).getByRole("button", { name: "Star session First session" }),
    ).toBeInTheDocument();

    await userEvent.click(
      within(card).getByRole("button", { name: "Share session First session" }),
    );
    await userEvent.click(
      within(card).getByRole("button", {
        name: "Regenerate session name for ses_1",
      }),
    );
    expect(onShareSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ses_1" }),
    );
    expect(onRegenerateSessionTitle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ses_1" }),
    );
    expect(onLoadMessages).not.toHaveBeenCalled();
  });

  it("keeps archive and delete in the session menu", async () => {
    const onPreferenceChange = vi.fn();
    const onDeleteSession = vi.fn();
    renderList({
      onDeleteSession,
      onPreferenceChange,
      sessionAccessRoles: { ses_1: "owner" },
    });

    const items = await openSessionMenu("First session");
    expect(items.map((item) => item.textContent)).toEqual([
      "Archive",
      "Delete",
    ]);

    const archiveItem = items.find((item) => item.textContent === "Archive");
    expect(archiveItem).toHaveAttribute(
      "aria-label",
      "Archive session First session",
    );
    await userEvent.click(archiveItem!);
    expect(onPreferenceChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ses_1" }),
      "archived",
    );
  });

  it("uses the same archived card style", () => {
    renderList({
      archivedExpanded: true,
      archivedSessions: [
        {
          ...sessions[0],
          title: "Archived session",
          preferenceState: "archived" as const,
        },
      ],
      onPreferenceChange: vi.fn(),
      sessionAccessRoles: { ses_1: "owner" },
    });

    const card = screen
      .getByText("Archived session")
      .closest(".session-card") as HTMLElement;
    expect(card).toHaveClass("archived");
    expect(card).toHaveClass("select-card");
  });
});
