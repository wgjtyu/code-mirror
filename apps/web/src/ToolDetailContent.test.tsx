import { AppShell, MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsoleProvider, type ConsoleContextValue } from "./ConsoleContext";
import { messageBlocks } from "./messageRendering";
import { ToolDetailContent } from "./ToolDetailContent";
import { ToolDetailPage } from "./ToolDetailPage";
import { useWebStore } from "./store";

const initialStore = useWebStore.getState();
const input = { command: "x".repeat(12000) + "INPUT_END" };
const output = "y".repeat(12000) + "OUTPUT_END\n<received-text>\n";

afterEach(() => {
    vi.unstubAllGlobals();
    useWebStore.setState(initialStore, true);
});

async function renderDetails(mobile: boolean, status = "completed", toolOutput = output) {
    const message = {
        info: { id: "msg_1", role: "assistant" },
        parts: [{
            id: "part_1",
            type: "tool",
            // task 未携带子代理会话时仍走通用卡片 + Details 弹窗路径。
            tool: "task",
            state: {
                title: "Run command",
                status,
                input,
                output: toolOutput,
                metadata: { privateRawOutput: "NOT_RECEIVED_OUTPUT" },
            },
        }],
    };
    useWebStore.setState({
        selectedDeviceId: "dev_1",
        selectedSessionId: "ses_1",
        messages: [message],
        messagesBySessionKey: {},
    });
    const context = { isMobileConsole: mobile, activeDirectory: "/app" } as ConsoleContextValue;
    render(
        <MantineProvider>
            <ConsoleProvider value={context}>
                <MemoryRouter initialEntries={["/devices/dev_1/projects/proj_1/sessions/ses_1/tools/msg_1/part_1"]}>
                    <AppShell>
                        {mobile ? (
                            <Routes>
                                <Route path="/devices/:deviceId/projects/:projectId/sessions/:sessionId/tools/:messageId/:partId" element={<ToolDetailPage />} />
                            </Routes>
                        ) : messageBlocks(message, "dev_1", "proj_1", "/app", () => () => undefined, "ses_1")}
                    </AppShell>
                </MemoryRouter>
            </ConsoleProvider>
        </MantineProvider>,
    );
    if (!mobile) await userEvent.click(screen.getByRole("button", { name: "Details" }));
    await screen.findByText("Input", { exact: true });
}

describe.each([false, true])("Tool details (mobile: %s)", (mobile) => {
    it("keeps input before output and independently expands and collapses received text without fetching", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        await renderDetails(mobile);

        const inputHeading = screen.getByText("Input", { exact: true });
        const outputHeading = screen.getByText("Output", { exact: true });
        expect(inputHeading.compareDocumentPosition(outputHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        const expandInput = screen.getByRole("button", { name: "Show full received input" });
        const expandOutput = screen.getByRole("button", { name: "Show full received output" });
        const inputCode = document.getElementById(expandInput.getAttribute("aria-controls")!)!;
        const outputCode = document.getElementById(expandOutput.getAttribute("aria-controls")!)!;
        expect(inputCode.textContent).not.toContain("INPUT_END");
        expect(outputCode.textContent).not.toContain("OUTPUT_END");
        expect(inputCode.textContent!.length).toBeLessThan(12100);
        expect(outputCode.textContent!.length).toBeLessThan(12100);
        expect(expandInput).toHaveAttribute("aria-expanded", "false");

        await userEvent.click(expandInput);
        expect(inputCode.textContent).toBe(JSON.stringify(input, null, 2));
        expect(outputCode.textContent).not.toContain("OUTPUT_END");
        await userEvent.click(expandOutput);
        expect(outputCode.textContent).toBe(output);
        expect(expandOutput).toHaveAttribute("aria-expanded", "true");
        expect(outputCode.querySelector("received-text")).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Collapse input" }));
        await userEvent.click(screen.getByRole("button", { name: "Collapse output" }));
        expect(inputCode.textContent).not.toContain("INPUT_END");
        expect(outputCode.textContent).not.toContain("OUTPUT_END");
        expect(screen.queryByText(/NOT_RECEIVED_OUTPUT/)).not.toBeInTheDocument();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("labels failed tool output as the error reason", async () => {
        await renderDetails(mobile, "error", "invalid tool string input");

        expect(screen.getByText("Error reason", { exact: true })).toBeInTheDocument();
        expect(screen.getByText("invalid tool string input", { exact: true })).toBeInTheDocument();
        expect(screen.queryByText("Output", { exact: true })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy full error reason" })).toBeInTheDocument();
    });

    it("copies all received output while collapsed, without metadata or a preview truncation marker", async () => {
        const user = userEvent.setup();
        const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        await renderDetails(mobile);

        await user.click(screen.getByRole("button", { name: "Copy full received output" }));
        expect(writeText).toHaveBeenCalledExactlyOnceWith(output);
        expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Show full received output" })).toHaveAttribute("aria-expanded", "false");
        expect(fetch).not.toHaveBeenCalled();
    });
});

describe("ToolDetailContent clipboard and boundaries", () => {
    it("does not report success before resolution or after a rejected retry, and allows recovery", async () => {
        const user = userEvent.setup();
        let finishCopy!: () => void;
        const writeText = vi.spyOn(navigator.clipboard, "writeText").mockImplementationOnce(() => new Promise<void>((resolve) => { finishCopy = resolve; }));
        render(<MantineProvider><ToolDetailContent input={{}} output="received" status="completed" tool="read" /></MantineProvider>);
        await user.click(screen.getByRole("button", { name: "Copy full received output" }));
        expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
        finishCopy();
        const copied = await screen.findByRole("button", { name: "Copied" });

        writeText.mockRejectedValueOnce(new Error("Permission denied"));
        await user.click(copied);
        expect(await screen.findByRole("alert")).toHaveTextContent("Could not copy output");
        expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();

        writeText.mockResolvedValueOnce();
        await user.click(screen.getByRole("button", { name: "Copy failed, retry" }));
        expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("does not report success when the clipboard API is unavailable", async () => {
        vi.stubGlobal("navigator", {});
        render(<MantineProvider><ToolDetailContent input={{}} output="received" status="error" tool="read" /></MantineProvider>);
        await userEvent.click(screen.getByRole("button", { name: "Copy full error reason" }));
        await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not copy error reason"));
        expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
    });

    it("states when a failed tool did not provide an error reason", () => {
        render(<MantineProvider><ToolDetailContent input={{}} output="" status="failed" tool="grep" /></MantineProvider>);
        expect(screen.getByText("No error reason was provided.")).toBeInTheDocument();
    });

    it("does not offer expansion at the preview limit or controls for empty output", () => {
        const { rerender } = render(<MantineProvider><ToolDetailContent input={{ path: "file" }} output={"x".repeat(12000)} status="completed" tool="read" /></MantineProvider>);
        expect(screen.queryByRole("button", { name: /Show full received/ })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Copy full received output" })).toBeInTheDocument();
        rerender(<MantineProvider><ToolDetailContent input={{}} output="" status="completed" tool="read" /></MantineProvider>);
        expect(screen.queryByText("Input", { exact: true })).not.toBeInTheDocument();
        expect(screen.queryByText("Output", { exact: true })).not.toBeInTheDocument();
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });
});
