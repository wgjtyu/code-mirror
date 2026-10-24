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

  it("keeps session IDs on one line", () => {
    renderList();

    expect(screen.getByText("ses_1")).toHaveClass("mobile-session-id");
    expect(screen.getByText("ses_1")).not.toHaveClass("wrap-code");
  });

  it("collapses card actions into one menu", async () => {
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

    // 星标、分享、重命名都不再占用卡片右侧的独立按钮。
    expect(
      screen.queryByRole("button", { name: "Star session First session" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Share session First session" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "Regenerate session name for ses_1",
      }),
    ).not.toBeInTheDocument();

    const items = await openSessionMenu("First session");
    expect(items.map((item) => item.textContent)).toEqual([
      "Star",
      "Archive",
      "Share",
      "Regenerate name",
      "Delete",
    ]);

    const shareItem = items.find((item) => item.textContent === "Share");
    expect(shareItem).toHaveAttribute(
      "aria-label",
      "Share session First session",
    );
    await userEvent.click(shareItem!);
    expect(onShareSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ses_1" }),
    );
    expect(onLoadMessages).not.toHaveBeenCalled();
  });

  it("puts star and archive actions in the menu for starred sessions", async () => {
    const onPreferenceChange = vi.fn();
    renderList({
      onPreferenceChange,
      sessionAccessRoles: { ses_1: "owner" },
      sessions: [
        {
          ...sessions[0],
          preferenceState: "starred" as const,
        },
        sessions[1],
      ],
    });

    const firstCard = screen.getByText("First session").closest(
      ".mobile-session-card",
    ) as HTMLElement;
    expect(within(firstCard).getByLabelText("Starred")).toBeInTheDocument();

    const items = await openSessionMenu("First session");
    const unstar = items.find((item) => item.textContent === "Unstar");
    expect(unstar).toHaveAttribute(
      "aria-label",
      "Unstar session First session",
    );
    await userEvent.click(unstar!);
    expect(onPreferenceChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ses_1" }),
      "normal",
    );
  });
});
