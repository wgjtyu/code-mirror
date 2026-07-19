import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { messageBlocks } from "./messageRendering";
import { codeMirrorAttachmentType } from "./api";
import { ConsoleProvider, type ConsoleContextValue } from "./ConsoleContext";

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

function renderBlocks(parts: Array<Record<string, unknown>>, sessionId = "ses_1") {
  const blocks = messageBlocks(
    { info: { id: "msg_1", role: "assistant" }, parts },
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
