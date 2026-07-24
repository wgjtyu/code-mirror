import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageBlobViewer, extractMessageBlobEntries } from "./MessageBlobViewer";

const id = "a".repeat(64);
const descriptor = (field: "diff" | "patch", preview = "preview", size = 3) => ({ type: "code-mirror-message-blob-v1" as const, blobID: field === "diff" ? id : "b".repeat(64), size, field, preview });
const location = { deviceId: "dev", projectPath: "/work", sessionId: "ses", messageId: "msg", partId: "part" };
function response(body: unknown) { return new Response(JSON.stringify({ ok: true, status: 200, body }), { headers: { "Content-Type": "application/json" } }); }
function renderViewer(metadata: unknown) { return render(<MantineProvider><MessageBlobViewer metadata={metadata} location={location} /></MantineProvider>); }

describe("MessageBlobViewer", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("extracts nested entries deterministically and ignores malformed/cyclic values", () => {
    const metadata: Record<string, unknown> = { files: [{ filePath: "b.ts", patch: descriptor("patch") }], diff: descriptor("diff") };
    metadata.cycle = metadata;
    const entries = extractMessageBlobEntries(metadata);
    expect(entries.map((entry) => entry.label)).toEqual(["b.ts · patch", "metadata.diff"]);
    expect(extractMessageBlobEntries({ bad: { ...descriptor("diff"), size: -1 } })).toEqual([]);
  });

  it("shows preview without fetching and loads one replacing chunk", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      const offset = Number(new URLSearchParams(request.query).get("offset"));
      return response({ blobID: id, field: "diff", offset, nextOffset: offset + 3, totalBytes: 6, eof: offset === 3, encoding: "base64", dataBase64: btoa(offset ? "new" : "old") });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderViewer({ diff: descriptor("diff", "preview", 6) });
    expect(screen.getByText("Preview")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Load chunk" }));
    expect(await screen.findByText("old")).toBeInTheDocument();
    expect(screen.getByText(/Bytes 0–3 of 6 bytes/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getByText("new")).toBeInTheDocument());
    expect(screen.queryByText("old")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() => expect(screen.getByText("old")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("offers retry after an initial error", async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(response({ blobID: id, field: "diff", offset: 0, nextOffset: 2, totalBytes: 2, eof: true, encoding: "base64", dataBase64: btoa("ok") }));
    vi.stubGlobal("fetch", fetchMock);
    renderViewer({ diff: descriptor("diff", "", 2) });
    await userEvent.click(screen.getByRole("button", { name: "Load chunk" }));
    expect(await screen.findByText("offline")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("ok")).toBeInTheDocument();
  });

  it("refetches trimmed UTF-8 bytes from the safe boundary", async () => {
    const emoji = new TextEncoder().encode("😀");
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      const offset = Number(new URLSearchParams(request.query).get("offset"));
      return response({ blobID: id, field: "diff", offset, nextOffset: offset === 0 ? 3 : 5, totalBytes: 5, eof: offset !== 0, encoding: "base64", dataBase64: btoa(String.fromCharCode(...(offset === 0 ? new Uint8Array([97, ...emoji.slice(0, 2)]) : emoji))) });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderViewer({ diff: descriptor("diff", "", 5) });
    await userEvent.click(screen.getByRole("button", { name: "Load chunk" }));
    expect(await screen.findByText(/Bytes 0–1 of 5 bytes/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("😀")).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).query).toContain("offset=1");
  });

  it("keeps preview and disables loading when the location is unavailable", () => {
    render(<MantineProvider><MessageBlobViewer metadata={{ diff: descriptor("diff") }} location={{ ...location, projectPath: "" }} /></MantineProvider>);
    expect(screen.getByText("Full content is unavailable for this session.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load chunk" })).toBeDisabled();
  });

  it("clears loading when the selected location changes and ignores stale fetches", async () => {
    let resolveFirst!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    const fetchMock = vi.fn(() => first);
    vi.stubGlobal("fetch", fetchMock);
    const view = renderViewer({ diff: descriptor("diff", "first"), patch: descriptor("patch", "second") });
    await userEvent.click(screen.getByRole("button", { name: "Load chunk" }));
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    view.rerender(<MantineProvider><MessageBlobViewer metadata={{ diff: descriptor("diff", "first"), patch: descriptor("patch", "second") }} location={{ ...location, messageId: "new-message" }} /></MantineProvider>);
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
    expect(screen.getByRole("button", { name: "Load chunk" })).toBeEnabled();
    resolveFirst(response({ blobID: id, field: "diff", offset: 0, nextOffset: 5, totalBytes: 5, eof: true, encoding: "base64", dataBase64: btoa("stale") }));
    await Promise.resolve();
    expect(screen.queryByText("stale")).toBeNull();
    expect(screen.queryByText("Failed to load blob")).toBeNull();
  });
});
