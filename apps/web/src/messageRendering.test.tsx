import { render, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messageBlocks, messageGroupSegments } from "./messageRendering";
import { codeMirrorAttachmentType } from "./api";
import { ConsoleProvider, type ConsoleContextValue } from "./ConsoleContext";
import { piChatMessagesToBundles } from "./piEvent";

const emptyConsoleContext = {
  error: "",
  isMobileConsole: false,
  consoleLayoutProps: {},
  headerProps: {},
  inboxProps: {},
  sharedProps: {},
  notificationProps: {},
  registerSubAgentMessageListener: () => () => undefined,
  selectedDeviceId: "dev_1",
  selectedProjectId: "proj_1",
  activeDirectory: "/tmp/workspace",
} as unknown as ConsoleContextValue;

function renderBlocks(parts: Array<Record<string, unknown>>, sessionId = "ses_1", info: { id: string; role?: string; completedTime?: number } = { id: "msg_1", role: "assistant" }) {
  const blocks = messageBlocks(
    { info, parts },
    "dev_1",
    "proj_1",
    "/tmp/workspace",
    () => () => undefined,
    sessionId,
  );
  return render(
    <MemoryRouter>
      <MantineProvider>
        <ConsoleProvider value={emptyConsoleContext}>{blocks}</ConsoleProvider>
      </MantineProvider>
    </MemoryRouter>,
  );
}

describe("messageBlocks attachment tool predicate", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("renders a Pi read tool collapsed and expands it inline", async () => {
    const { container } = renderBlocks([{ id: "pit_1", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/main.ts" }, output: "source" } }]);
    expect(screen.getByText("Read src/main.ts")).toBeInTheDocument();
    expect(screen.getByText("completed")).toBeInTheDocument();
    expect(container.querySelector(".tool-card-compact")).toBeInTheDocument();
    expect(container.querySelector(".tool-card-chevron.is-expanded")).not.toBeInTheDocument();
    expect(screen.queryByText("source")).not.toBeInTheDocument();
    const expand = screen.getByRole("button", { name: "Expand Read src/main.ts" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(expand);
    expect(expand).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".tool-card-chevron.is-expanded")).toBeInTheDocument();
    expect(await screen.findByText("source")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Collapse Read src/main.ts" }));
    expect(screen.queryByText("source")).not.toBeInTheDocument();
    expect(container.querySelector(".tool-card-chevron.is-expanded")).not.toBeInTheDocument();
  });

  it("collapses adjacent bash, grep, write, and read calls into one expandable batch", async () => {
    const { container } = renderBlocks([
      { id: "pit_bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "all green" } },
      { id: "pit_grep", type: "tool", tool: "grep", state: { status: "error", input: { pattern: "useEffect", path: "src" }, output: "src/app.ts:1" } },
      { id: "pit_write", type: "tool", tool: "write", state: { status: "completed", input: { path: "src/a.ts" } } },
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/b.ts", offset: 10, limit: 20 }, output: "lines" } },
    ]);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
    expect(screen.getByText("4 tool calls")).toBeInTheDocument();
    expect(screen.getByText("bash ×1 · grep ×1 · write ×1 · read ×1")).toBeInTheDocument();
    expect(screen.getByText("failed")).toBeInTheDocument();
    expect(screen.queryByText("npm test")).not.toBeInTheDocument();
    expect(screen.queryByText("all green")).not.toBeInTheDocument();

    const expandBatch = screen.getByRole("button", { name: "Expand 4 tool calls" });
    expect(expandBatch).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(expandBatch);
    expect(expandBatch).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("Search useEffect in src")).toBeInTheDocument();
    expect(screen.getByText("Write src/a.ts")).toBeInTheDocument();
    expect(screen.getByText("Read src/b.ts (line 10, limit 20)")).toBeInTheDocument();
    // Batch entries open expanded so the group is the only collapse boundary.
    expect(await screen.findByText("all green")).toBeInTheDocument();
    expect(await screen.findByText("src/app.ts:1")).toBeInTheDocument();
    expect(screen.getAllByText("Input")).toHaveLength(4);

    // A single entry can still be collapsed on its own.
    await userEvent.click(screen.getByRole("button", { name: "Collapse npm test" }));
    expect(screen.queryByText("all green")).not.toBeInTheDocument();
    expect(screen.getByText("src/app.ts:1")).toBeInTheDocument();
  });

  it("splits batches at readable text and batches edit with its neighbors", () => {
    const { container } = renderBlocks([
      { id: "pit_bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } },
      { id: "pit_text", type: "text", text: "First pass finished." },
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
      { id: "pit_edit", type: "tool", tool: "edit", state: { status: "completed", input: { path: "src/a.ts" } } },
      { id: "pit_grep", type: "tool", tool: "grep", state: { status: "completed", input: { pattern: "fn", path: "src" }, output: "src/a.ts:1" } },
    ]);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
    expect(screen.getByText("First pass finished.")).toBeInTheDocument();
    // 文本前的单个 bash 仍是独立折叠行。
    expect(screen.getByText("npm test")).toBeInTheDocument();
    // 文本后的 read/edit/grep 合并为一个批次，折叠时不显示各行标题。
    expect(screen.getByText("3 tool calls")).toBeInTheDocument();
    expect(screen.getByText("read ×1 · edit ×1 · grep ×1")).toBeInTheDocument();
    expect(screen.queryByText("Edit src/a.ts")).not.toBeInTheDocument();
  });

  it("keeps a batch together across invisible step parts", () => {
    const { container } = renderBlocks([
      { id: "pit_bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } },
      { id: "pit_step", type: "step-start" },
      { id: "pit_snapshot", type: "snapshot" },
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
    ]);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
    expect(screen.getByText("2 tool calls")).toBeInTheDocument();
  });

  it("drops a clean step finish between two compact calls", () => {
    const { container } = renderBlocks([
      { id: "pit_bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } },
      { id: "psf_1", type: "step-finish", reason: "completed", tokens: { total: 1200 } },
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
    ]);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
    expect(screen.queryByText(/context tokens/)).not.toBeInTheDocument();
  });

  it("keeps a failed step finish visible and splits the batch", () => {
    const { container } = renderBlocks([
      { id: "pit_bash", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } },
      { id: "psf_1", type: "step-finish", reason: "error" },
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
    ]);
    expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(0);
    expect(screen.getByText("Step failed")).toBeInTheDocument();
  });

  it("keeps the final step finish of a run", () => {
    renderBlocks([
      { id: "pit_read", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } },
      { id: "pit_text", type: "text", text: "Done." },
      { id: "psf_1", type: "step-finish", reason: "completed", tokens: { total: 900 } },
    ]);
    expect(screen.getByText(/context tokens/)).toBeInTheDocument();
  });

  it("keeps the tool detail route for compact cards on the mobile console", async () => {
    const mobileContext = { ...emptyConsoleContext, isMobileConsole: true } as unknown as ConsoleContextValue;
    const blocks = messageBlocks(
      { info: { id: "msg_1", role: "assistant" }, parts: [{ id: "pit_mobile", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/main.ts" }, output: "source" } }] },
      "dev_1",
      "proj_1",
      "/tmp/workspace",
      () => () => undefined,
      "ses_1",
    );
    render(
      <MemoryRouter initialEntries={["/"]}>
        <MantineProvider>
          <ConsoleProvider value={mobileContext}>
            <Routes>
              <Route path="/" element={<>{blocks}</>} />
              <Route path="/devices/:deviceId/projects/:projectId/sessions/:sessionId/tools/:messageId/:partId" element={<div>tool detail route</div>} />
            </Routes>
          </ConsoleProvider>
        </MantineProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByText("source")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Open Read src/main.ts details" }));
    expect(await screen.findByText("tool detail route")).toBeInTheDocument();
  });

    it("renders Pi mutation paths and a nonempty redacted command title", async () => {
        const [message] = piChatMessagesToBundles([{
            id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z",
            tools: [
                { id: "pit_1", name: "bash", input: { command: "npm test" }, status: "completed" },
                { id: "pit_2", name: "edit", input: { path: "src/app.ts" }, status: "completed" },
                { id: "pit_3", name: "write", input: { external: true }, status: "completed" },
            ],
        }]);
        const { container } = renderBlocks(message.parts, "pis_1", message.info);
        expect(container.querySelectorAll(".tool-batch-card")).toHaveLength(1);
        expect(screen.getByText("3 tool calls")).toBeInTheDocument();
        expect(screen.getByText("bash ×1 · edit ×1 · write ×1")).toBeInTheDocument();
        expect(screen.queryByText("Used edit")).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Expand 3 tool calls" }));
        expect(screen.getByText("npm test")).toBeInTheDocument();
        expect(screen.getByText("Edit src/app.ts")).toBeInTheDocument();
        expect(screen.getByText("Write file (path hidden)")).toBeInTheDocument();
    });

  it("renders metadata-only apply_patch details and loads its blob with the exact tuple", async () => {
    const blobID = "c".repeat(64);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify({ ok: true, status: 200, body: { blobID, field: "diff", offset: 0, nextOffset: 2, totalBytes: 2, eof: true, encoding: "base64", dataBase64: btoa("ok") } }), { headers: { "Content-Type": "application/json" } })));
    renderBlocks([{ type: "tool", id: "part_1", tool: "apply_patch", state: { status: "completed", metadata: { files: [{ filePath: "src/a.ts", patch: { type: "code-mirror-message-blob-v1", blobID, size: 2, field: "patch", preview: "preview" } }] } } }]);
    await userEvent.click(screen.getByRole("button", { name: "Expand Edited files" }));
    expect(await screen.findByText("Preview")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load chunk" }));
    expect(await screen.findByText("ok")).toBeInTheDocument();
    const call = (fetch as unknown as { mock: { calls: Array<[RequestInfo, RequestInit]> } }).mock.calls[0];
    const body = JSON.parse(String(call[1].body));
    expect(call[0]).toBe("/api/devices/dev_1/opencode");
    expect(body).toMatchObject({ projectPath: "/tmp/workspace", path: `/session/ses_1/message/msg_1/part/part_1/blob/${blobID}`, query: "offset=0&limit=262144" });
  });

  it("finds a blob in state input and renders one viewer for a non-tool patch part", () => {
    const blobID = "d".repeat(64);
    renderBlocks([{ type: "patch", id: "patch_1", files: [], input: { patchText: { type: "code-mirror-message-blob-v1", blobID, size: 2, field: "patchText", preview: "input preview" } } }]);
    expect(screen.getByText("input preview")).toBeInTheDocument();
    expect(screen.getByText("patchText")).toBeInTheDocument();
  });
  it("renders image attachment card for legacy upload_local_file tool", () => {
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "0123456789abcdef0123456789abcdef",
      filename: "screenshot.png",
      mime: "image/png",
      size: 1234,
    };
    renderBlocks([
      {
        type: "tool",
        tool: "upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    const button = screen.getByRole("button", { name: /Open image screenshot\.png/ });
    expect(button).toBeInTheDocument();
    const img = button.querySelector("img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.src).toContain("token=0123456789abcdef0123456789abcdef");
    expect(img?.src).toContain("sessionId=ses_1");
    expect(img?.src).toContain("/attachments/preview");
    expect(screen.getByText(/screenshot\.png/)).toBeInTheDocument();
    expect(screen.getByText(/1\.2 KB/)).toBeInTheDocument();
  });

  it("renders image attachment card for qualified code-mirror_upload_local_file tool", () => {
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "abcdef0123456789abcdef0123456789",
      filename: "diagram.png",
      mime: "image/png",
      size: 5678,
    };
    renderBlocks([
      {
        type: "tool",
        tool: "code-mirror_upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    expect(screen.getByRole("button", { name: /Open image diagram\.png/ })).toBeInTheDocument();
    const img = document.querySelector("img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.src).toContain("token=abcdef0123456789abcdef0123456789");
    expect(img?.src).toContain("/attachments/preview");
  });

  it("does not render attachment card for unrelated qualified tool names", () => {
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "0123456789abcdef0123456789abcdef",
      filename: "secret.png",
      mime: "image/png",
      size: 1,
    };
    const { container } = renderBlocks([
      {
        type: "tool",
        tool: "other_upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    expect(screen.queryByRole("button", { name: /Open image/ })).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("image preview lightbox", () => {
  it("opens modal on click and includes download link for MCP image", async () => {
    const user = userEvent.setup();
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "lightbox-token-0000",
      filename: "preview.png",
      mime: "image/png",
      size: 2048,
    };
    renderBlocks([
      {
        type: "tool",
        tool: "upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    const button = screen.getByRole("button", { name: /Open image preview\.png/ });
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "preview.png" });
    expect(dialog).toBeInTheDocument();
    const downloadLink = screen.getByRole("link", { name: /Download/ });
    expect(downloadLink).toBeInTheDocument();
    expect(downloadLink.getAttribute("href")).toContain("/attachments/download");
    expect(downloadLink.getAttribute("href")).toContain("token=lightbox-token-0000");
    const closeButton = screen.getByRole("button", { name: /Close preview\.png/ });
    expect(closeButton).toBeInTheDocument();
  });

  it("shows preview unavailable and download on image failure", async () => {
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "broken-token",
      filename: "broken.png",
      mime: "image/png",
      size: 100,
    };
    renderBlocks([
      {
        type: "tool",
        tool: "upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    const img = document.querySelector("img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    act(() => {
      img?.dispatchEvent(new Event("error", { bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.getByText("Preview unavailable")).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "Download" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open image/ })).toBeNull();
  });

  it("uses shared image preview for native data image file parts", () => {
    renderBlocks([
      {
        type: "file",
        filename: "native.png",
        mime: "image/png",
        url: "data:image/png;base64,AAAA",
      },
    ]);
    const button = screen.getByRole("button", { name: /Open image native\.png/ });
    expect(button).toBeInTheDocument();
    const img = button.querySelector("img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.src.startsWith("data:image/png;base64,")).toBe(true);
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");
  });

  it("keeps non-image MCP attachments as download cards", () => {
    const envelope = {
      type: codeMirrorAttachmentType,
      token: "doc-token",
      filename: "notes.txt",
      mime: "text/plain",
      size: 50,
    };
    renderBlocks([
      {
        type: "tool",
        tool: "upload_local_file",
        state: {
          status: "completed",
          output: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
        },
      },
    ]);
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.getByText(/text\/plain/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download" })).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("SubAgentTaskBlock", () => {
  const baseTaskPart = {
    id: "part_task",
    type: "tool",
    tool: "task",
    state: {
      status: "running",
      input: { description: "Deploy iOS app to TestFlight", subagent_type: "device-deployer" },
      metadata: {
        sessionId: "ses_child_abc123",
        parentSessionId: "ses_parent",
        model: { providerID: "tinycat-openai", modelID: "mimo-v2.5-pro" },
      },
    },
  };

  it("renders accessible region with identity eyebrow, status, and chips", () => {
    renderBlocks([baseTaskPart]);
    const region = screen.getByRole("region", { name: /Sub-agent task:/ });
    expect(region).toBeInTheDocument();
    expect(within(region).getByText("Sub-agent execution")).toBeInTheDocument();
    expect(within(region).getByText("Running")).toBeInTheDocument();
    expect(within(region).getByText("device-deployer")).toBeInTheDocument();
    const viewBtn = within(region).getByRole("button", { name: "View sub-agent messages" });
    expect(viewBtn).toBeInTheDocument();
    expect(within(region).queryByRole("button", { name: /Details/ })).not.toBeInTheDocument();
  });

  it("renders long titles with a tooltip instead of breaking layout", () => {
    const longTitle = "A".repeat(200);
    renderBlocks([{
      ...baseTaskPart,
      state: { ...baseTaskPart.state, input: { description: longTitle, subagent_type: "device-deployer" } },
    }]);
    const titleEl = screen.getByTitle(longTitle);
    expect(titleEl).toBeInTheDocument();
    expect(titleEl.textContent).toHaveLength(200);
  });

  it("does not label decorative progress bar to screen readers", () => {
    renderBlocks([baseTaskPart]);
    expect(screen.queryByRole("progressbar", { name: /progress/i })).toBeNull();
  });

  it("opens sub-agent modal with semantic close label and live region", async () => {
    const user = userEvent.setup();
    renderBlocks([{
      ...baseTaskPart,
      state: { ...baseTaskPart.state, status: "completed", output: "done" },
    }]);
    await user.click(screen.getByRole("button", { name: "View sub-agent messages" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Close sub-agent execution:/ })).toBeInTheDocument();
    expect(document.querySelector('[role="status"][aria-live="polite"]')).toBeInTheDocument();
  });

  it("renders modal with shared message card and explicit execution status", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      status: 200,
      body: [{
        info: { id: "msg_child", role: "assistant" },
        parts: [{ id: "p1", type: "text", text: "hello" }],
      }],
    }), { headers: { "Content-Type": "application/json" } })));
    renderBlocks([{
      ...baseTaskPart,
      state: { ...baseTaskPart.state, status: "completed" },
    }]);
    await user.click(screen.getByRole("button", { name: "View sub-agent messages" }));
    expect(await screen.findByText("hello")).toBeInTheDocument();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("Completed")).toBeInTheDocument();
    expect(dialog.querySelector(".message-card")).not.toBeNull();
    expect(dialog.querySelector(".message-role-badge")).not.toBeNull();
    expect(dialog.querySelector(".sub-agent-execution-list")).toBeNull();
    expect(dialog.querySelector(".sub-agent-message-item")).toBeNull();
    expect(dialog.querySelector(".sub-agent-message-role-tag")).toBeNull();
    const modalViewport = dialog.querySelector(".sub-agent-modal-viewport");
    expect(modalViewport).not.toBeNull();
    expect(modalViewport?.querySelector(".message-feed")).not.toBeNull();
    expect(modalViewport?.querySelector(".sub-agent-compact-meta")).toBeNull();
    expect(modalViewport?.querySelector(".sub-agent-compact-alert")).toBeNull();
  });
});

describe("step finish metadata", () => {
  afterEach(() => vi.useRealTimers());

  it("renders the successful metadata in reason, tokens, cost, time order", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 2, 20, 0));
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    renderBlocks(
      [{ id: "step_1", type: "step-finish", reason: "stop", tokens: { total: 143000 }, cost: 0.1234 }],
      "ses_1",
      { id: "msg_1", role: "assistant", completedTime: completed },
    );

    expect(screen.getByText("Completed · 143K context tokens · $0.1234 · 18:23")).toBeInTheDocument();
  });

  it("renders only the segments that are present", () => {
    renderBlocks(
      [{ id: "step_2", type: "step-finish", reason: "stop", tokens: { total: 250 } }],
      "ses_1",
      { id: "msg_2", role: "assistant" },
    );

    expect(screen.getByText("Completed · 250 context tokens")).toBeInTheDocument();
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(screen.queryByText(/\d{2}:\d{2}/)).toBeNull();
  });

  it("renders the failed step with reason in title and time at the end of the detail line", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 3, 12, 0));
    const completed = new Date(2026, 0, 2, 18, 23, 41).getTime();
    renderBlocks(
      [{ id: "step_3", type: "step-finish", reason: "error", tokens: { total: 143000 }, cost: 0.1234 }],
      "ses_1",
      { id: "msg_3", role: "assistant", completedTime: completed },
    );

    expect(screen.getByText("Step failed")).toBeInTheDocument();
    expect(screen.queryByText(/^Step failed · /)).toBeNull();
    expect(screen.getByText("Assistant step failed after 143K context tokens · $0.1234 · 昨天 18:23")).toBeInTheDocument();
  });
});

describe("pi error metadata", () => {
  it("renders a failed pi response with the bridge-provided message", () => {
    const bundles = piChatMessagesToBundles([{ id: "pim_1", role: "assistant", createdAt: "2026-01-01T00:00:00Z", error: { reason: "error", message: "provider returned 500" } }]);
    renderBlocks(bundles[0].parts, "ses_1", { id: "pim_1", role: "assistant" });
    expect(screen.getByText("Response failed")).toBeInTheDocument();
    expect(screen.getByText("provider returned 500")).toBeInTheDocument();
    expect(screen.getByText("error")).toBeInTheDocument();
  });

  it("renders a truncated pi response without bridge text", () => {
    const bundles = piChatMessagesToBundles([{ id: "pim_2", role: "assistant", createdAt: "2026-01-01T00:00:00Z", error: { reason: "length" } }]);
    renderBlocks(bundles[0].parts, "ses_1", { id: "pim_2", role: "assistant" });
    expect(screen.getByText("Response truncated")).toBeInTheDocument();
    expect(screen.getByText("The model stopped before finishing the response")).toBeInTheDocument();
  });
});

describe("messageGroupSegments cross-message batching", () => {
  it("bashes tool calls that span several assistant messages of one group", () => {
    const segments = messageGroupSegments(
      [
        { info: { id: "msg_1", role: "assistant" }, parts: [{ id: "pit_1", type: "tool", tool: "bash", state: { status: "completed", input: { command: "npm test" }, output: "ok" } }] },
        { info: { id: "msg_2", role: "assistant" }, parts: [{ id: "pit_2", type: "tool", tool: "read", state: { status: "completed", input: { path: "src/a.ts" }, output: "content" } }] },
        { info: { id: "msg_3", role: "assistant" }, parts: [{ id: "p_3", type: "text", text: "Done." }] },
      ],
      "dev_1",
      "proj_1",
      "/tmp/workspace",
      true,
      () => () => undefined,
      "ses_1",
    );
    // The batch attaches to its first contributing message; text keeps its own.
    expect(segments.map((segment) => segment.messageId)).toEqual(["msg_1", "msg_3"]);
    render(
      <MemoryRouter>
        <MantineProvider>
          <ConsoleProvider value={emptyConsoleContext}>{segments.map((segment) => segment.node)}</ConsoleProvider>
        </MantineProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("2 tool calls")).toBeInTheDocument();
    expect(screen.getByText("bash ×1 · read ×1")).toBeInTheDocument();
    expect(screen.getByText("Done.")).toBeInTheDocument();
  });
});
