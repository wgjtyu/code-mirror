import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { ProjectPanel } from "./ProjectPanel";

function baseProps() {
    return {
        busy: false,
        currentPath: "/Users/me/old-project",
        onOpen: vi.fn(),
        onPathChange: vi.fn(),
        onRefreshProjects: vi.fn(),
        onSelectProject: vi.fn(),
        onShareProject: vi.fn(),
        projectStatusByPath: {},
        projects: [],
        projectResourcesByDirectory: {},
        selectedDeviceId: "dev_1",
    };
}

function renderPanel(props: ReturnType<typeof baseProps>) {
    return (
        <MantineProvider>
            <ProjectPanel {...props} />
        </MantineProvider>
    );
}

describe("ProjectPanel path input", () => {
    it("persists the typed path only after the input pauses", () => {
        vi.useFakeTimers();
        const props = baseProps();
        render(renderPanel(props));
        const input = screen.getByLabelText("Project path") as HTMLInputElement;
        fireEvent.change(input, { target: { value: "/Users/me/new-project" } });
        // 按键过程中不写全局状态，避免每次输入都重渲染整个控制台。
        expect(props.onPathChange).not.toHaveBeenCalled();
        act(() => vi.advanceTimersByTime(249));
        expect(props.onPathChange).not.toHaveBeenCalled();
        act(() => vi.advanceTimersByTime(1));
        expect(props.onPathChange).toHaveBeenCalledWith("/Users/me/new-project");
        vi.useRealTimers();
    });

    it("opens the project with the current draft without waiting for the debounce", () => {
        vi.useFakeTimers();
        const props = baseProps();
        render(renderPanel(props));
        const input = screen.getByLabelText("Project path") as HTMLInputElement;
        fireEvent.change(input, { target: { value: "/Users/me/new-project" } });
        fireEvent.click(screen.getByRole("button", { name: "Open" }));
        expect(props.onPathChange).toHaveBeenCalledWith("/Users/me/new-project");
        expect(props.onOpen).toHaveBeenCalledWith("/Users/me/new-project");
        vi.useRealTimers();
    });

    it("adopts an externally selected project path", () => {
        const props = baseProps();
        const { rerender } = render(renderPanel(props));
        const input = screen.getByLabelText("Project path") as HTMLInputElement;
        fireEvent.change(input, { target: { value: "/Users/me/typing" } });
        rerender(renderPanel({ ...props, currentPath: "/Users/me/other-project" }));
        expect(input.value).toBe("/Users/me/other-project");
    });
});
