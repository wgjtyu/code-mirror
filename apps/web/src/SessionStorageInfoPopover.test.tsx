import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPiSession } from "./api";
import { getCachedSessionMessageStats } from "./messageCacheDb";
import { SessionStorageInfoPopover } from "./SessionStorageInfoPopover";

vi.mock("./api", () => ({ getPiSession: vi.fn() }));
vi.mock("./messageCacheDb", () => ({ getCachedSessionMessageStats: vi.fn() }));

const getPiSessionMock = vi.mocked(getPiSession);
const getCachedSessionMessageStatsMock = vi.mocked(getCachedSessionMessageStats);

function renderPopover(piTextOnly = true) {
  return render(
    <MantineProvider>
      <SessionStorageInfoPopover
        deviceId="dev_1"
        piTextOnly={piTextOnly}
        sessionId="ses_1"
      />
    </MantineProvider>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("SessionStorageInfoPopover", () => {
  it("shows Pi and Web cache message counts and sizes", async () => {
    getPiSessionMock.mockResolvedValue({
      id: "ses_1",
      deviceId: "dev_1",
      projectId: "proj_1",
      accessRole: "owner",
      messageCount: 42,
      sizeBytes: 2048,
      persisted: true,
      active: true,
    });
    getCachedSessionMessageStatsMock.mockResolvedValue({
      available: true,
      messageCount: 10,
      sizeBytes: 512,
    });

    renderPopover();
    expect(getPiSessionMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Session storage information" }));

    expect(await screen.findByText("42")).toBeInTheDocument();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();
    expect(screen.getByText("10")).toBeInTheDocument();
    expect(screen.getByText("512 B")).toBeInTheDocument();
    expect(screen.getByText("Pi")).toBeInTheDocument();
    expect(screen.getByText("Web cache")).toBeInTheDocument();
    expect(getPiSessionMock).toHaveBeenCalledWith("dev_1", "ses_1");
    expect(getCachedSessionMessageStatsMock).toHaveBeenCalledWith("dev_1:ses_1");
  });

  it("keeps Web cache stats when Pi stats are unavailable", async () => {
    getPiSessionMock.mockRejectedValue(new Error("offline"));
    getCachedSessionMessageStatsMock.mockResolvedValue({
      available: false,
      messageCount: 0,
      sizeBytes: 0,
    });

    renderPopover();
    fireEvent.click(screen.getByRole("button", { name: "Session storage information" }));

    expect(await screen.findByText("Some session storage data is unavailable.")).toBeInTheDocument();
    expect(screen.getAllByText("Unavailable")).toHaveLength(4);
  });

  it("does not read Pi stats for a non-Pi session", async () => {
    getCachedSessionMessageStatsMock.mockResolvedValue({
      available: true,
      messageCount: 3,
      sizeBytes: 256,
    });

    renderPopover(false);
    fireEvent.click(screen.getByRole("button", { name: "Session storage information" }));

    expect(await screen.findByText("3")).toBeInTheDocument();
    expect(screen.getByText("256 B")).toBeInTheDocument();
    expect(screen.queryByText("Pi")).not.toBeInTheDocument();
    expect(getPiSessionMock).not.toHaveBeenCalled();
  });
});
