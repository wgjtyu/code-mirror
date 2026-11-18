import { describe, expect, it, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { ChatPanel } from "./ChatPanel";

const messageListCalls: Array<Record<string, unknown>> = [];

vi.mock("./MessageList", () => ({
    MessageList: (props: Record<string, unknown>) => {
        messageListCalls.push(props);
        return <div data-testid="message-list" />;
    },
}));

function baseProps() {
    return {
        busy: false,
        canPrintMessage: () => true,
        contextCompactDisabled: false,
        contextCompactPending: false,
        contextUsage: null,
        deviceId: "dev_1",
        disabled: false,
        eventState: "live" as const,
        handlePromptKeyDown: () => undefined,
        messageBlocks: () => [],
        messageViewport: createRef<HTMLDivElement>(),
        hasOlderMessages: false,
        messagesLoading: false,
        messages: [],
        models: [],
        modelSelectDisabled: false,
        olderMessagesLoading: false,
        onCompactContext: () => undefined,
        onLoadOlderMessages: () => undefined,
        onModelChange: () => undefined,
        onPrintMessage: () => undefined,
        onPromptAttachmentsChange: () => undefined,
        onPromptChange: () => undefined,
        onScrollMessagesToEnd: () => undefined,
        onStopSession: () => undefined,
        onSubmit: (event: { preventDefault: () => void }) => event.preventDefault(),
        projectId: "project_1",
        prompt: "",
        promptInputRef: createRef<HTMLTextAreaElement>(),
        readOnlyNotice: "",
        selectedModelKey: "",
        sendShortcut: "meta-enter" as const,
        sendShortcutLabel: () => "Mod+Enter",
        sessionStatus: "idle",
        sessionStatusDetail: { type: "idle" as const },
        stopSessionBusy: false,
        stopSessionDisabled: false,
    };
}

describe("ChatPanel model catalog feedback", () => {
    it("forwards the failure status and uses the refresh callback for retry", async () => {
        const onModelPickerOpen = vi.fn();
        render(
            <MantineProvider>
                <ChatPanel
                    {...baseProps()}
                    modelPickerInspectable
                    modelCatalogStatus="error"
                    onModelPickerOpen={onModelPickerOpen}
                />
            </MantineProvider>,
        );
        await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Could not load models");
        expect(onModelPickerOpen).toHaveBeenCalledTimes(1);
        await userEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
        expect(onModelPickerOpen).toHaveBeenCalledTimes(2);
    });
});

describe("ChatPanel message list callbacks", () => {
    it("keeps the forwarded fork callback stable across parent renders", () => {
        // 每次渲染都传入不同身份的回调，模拟 App 的重建行为。
        const firstFork = vi.fn();
        const secondFork = vi.fn();
        const props = baseProps();
        const { rerender } = render(
            <MantineProvider>
                <ChatPanel {...props} onForkMessage={firstFork} />
            </MantineProvider>,
        );
        const firstHandler = messageListCalls[messageListCalls.length - 1].onForkMessage;
        expect(typeof firstHandler).toBe("function");

        rerender(
            <MantineProvider>
                <ChatPanel {...props} onForkMessage={secondFork} />
            </MantineProvider>,
        );
        const secondHandler = messageListCalls[messageListCalls.length - 1].onForkMessage;
        // 身份不变，消息列表的 memo 才能跳过整表重渲染。
        expect(secondHandler).toBe(firstHandler);
        (secondHandler as (messageId: string) => void)("msg_1");
        // 稳定包装器必须调用最新的回调，不能持有旧闭包。
        expect(secondFork).toHaveBeenCalledWith("msg_1");
        expect(firstFork).not.toHaveBeenCalled();
    });

    it("removes the forwarded fork callback when branching is unavailable", () => {
        const props = baseProps();
        const { rerender } = render(
            <MantineProvider>
                <ChatPanel {...props} onForkMessage={() => undefined} />
            </MantineProvider>,
        );
        expect(typeof messageListCalls[messageListCalls.length - 1].onForkMessage).toBe("function");

        rerender(
            <MantineProvider>
                <ChatPanel {...props} onForkMessage={undefined} />
            </MantineProvider>,
        );
        expect(messageListCalls[messageListCalls.length - 1].onForkMessage).toBeUndefined();
    });
});
