import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCachedSessionMessageSummaries } from "./messageCacheDb";
import { StorageDetailsView } from "./StorageDetailsView";
import { useWebStore } from "./store";

vi.mock("./messageCacheDb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./messageCacheDb")>();
  return { ...actual, listCachedSessionMessageSummaries: vi.fn() };
});

const listMock = vi.mocked(listCachedSessionMessageSummaries);

function renderView(onBack = vi.fn()) {
  return render(
    <MantineProvider>
      <StorageDetailsView onBack={onBack} />
    </MantineProvider>,
  );
}

beforeEach(() => {
  useWebStore.setState({
    devices: [
      { id: "dev_1", name: "Studio Mac", revoked: false, online: true, createdAt: "2026-01-01" },
      { id: "dev_2", name: "Laptop", revoked: false, online: true, createdAt: "2026-01-01" },
    ],
    sessions: [
      { id: "ses_small", title: "Small session" },
      { id: "ses_big", title: "Big session" },
    ],
    sessionsByProjectKey: {},
    sessionProjectIndex: {},
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("StorageDetailsView", () => {
  it("shows per-session sizes, totals and supports recent sorting", async () => {
    listMock.mockResolvedValue({
      available: true,
      items: [
        { key: "dev_1:ses_small", deviceId: "dev_1", sessionId: "ses_small", messageCount: 2, sizeBytes: 512, updatedAt: 3_000 },
        { key: "dev_2:ses_big", deviceId: "dev_2", sessionId: "ses_big", messageCount: 8, sizeBytes: 4096, updatedAt: 2_000 },
      ],
    });

    renderView();
    expect(await screen.findByText("Big session")).toBeInTheDocument();
    const rows = screen.getAllByTestId("storage-detail-row");
    expect(rows[0]).toHaveTextContent("Big session");
    expect(rows[0]).toHaveTextContent("Laptop");
    expect(rows[0]).toHaveTextContent("4.0 KB");
    expect(rows[0]).toHaveTextContent("8 messages");
    expect(rows[1]).toHaveTextContent("Small session");
    expect(screen.getByText("2 sessions")).toBeInTheDocument();
    expect(screen.getByText("10 messages")).toBeInTheDocument();
    expect(screen.getByText("4.5 KB")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Recent" }));
    const recentRows = screen.getAllByTestId("storage-detail-row");
    expect(recentRows[0]).toHaveTextContent("Small session");
    expect(recentRows[1]).toHaveTextContent("Big session");
  });

  it("returns to the storage card", async () => {
    listMock.mockResolvedValue({ available: true, items: [] });
    const onBack = vi.fn();
    renderView(onBack);
    expect(await screen.findByText("No cached sessions.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Back to storage" }));
    expect(onBack).toHaveBeenCalledOnce();
  });
});
