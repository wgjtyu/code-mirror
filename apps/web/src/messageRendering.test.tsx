import { render, screen } from "@testing-library/react";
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
    expect(screen.getByText("screenshot.png")).toBeInTheDocument();
    expect(screen.getByText("image/png")).toBeInTheDocument();
    const img = document.querySelector("img") as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.src).toContain("token=0123456789abcdef0123456789abcdef");
    expect(img?.src).toContain("sessionId=ses_1");
    expect(img?.src).toContain("/attachments/preview");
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
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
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
    expect(screen.queryByText("secret.png")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });
});
