import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { ModelPickerModal } from "./ModelPickerModal";
import { MobileOverlayProvider } from "./useMobileOverlayHistory";

type PickerProps = ComponentProps<typeof ModelPickerModal>;

const models: PickerProps["models"] = [{
    key: "local/model-1",
    providerID: "local",
    modelID: "model-1",
    name: "Model One",
    reasoning: false,
}];

function renderPicker(isMobile: boolean, overrides: Partial<PickerProps> = {}) {
    const props: PickerProps = {
        disabled: false,
        models: [],
        opened: true,
        selectedModelKey: "",
        onChange: vi.fn(),
        onClose: vi.fn(),
        onRetry: vi.fn(),
        ...overrides,
    };
    const view = (next: PickerProps) => (
        <MantineProvider>
            <MobileOverlayProvider isMobile={isMobile}>
                <ModelPickerModal {...next} />
            </MobileOverlayProvider>
        </MantineProvider>
    );
    const result = render(view(props));
    return {
        ...props,
        rerender: (next: Partial<PickerProps>) => result.rerender(view({ ...props, ...next })),
    };
}

for (const isMobile of [false, true]) {
    describe(`ModelPickerModal catalog status (${isMobile ? "mobile" : "desktop"})`, () => {
        it("shows a load failure and allows retry without calling model selection", async () => {
            const { onRetry, onChange } = renderPicker(isMobile, { catalogStatus: "error" });
            expect(screen.getByRole("alert")).toHaveTextContent("Could not load models");
            expect(screen.queryByText("No models found")).not.toBeInTheDocument();
            expect(screen.getByRole("button", { name: "Use selected model" })).toBeDisabled();
            await userEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
            expect(onRetry).toHaveBeenCalledTimes(1);
            expect(onChange).not.toHaveBeenCalled();
        });

        it("keeps retry available to viewers", async () => {
            const { onRetry } = renderPicker(isMobile, { catalogStatus: "error", disabled: true });
            await userEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
            expect(onRetry).toHaveBeenCalledTimes(1);
            expect(screen.getByRole("button", { name: "Use selected model" })).toBeDisabled();
        });

        it("shows loading instead of an empty catalog while retrying, then shows recovered models", async () => {
            const { rerender } = renderPicker(isMobile, { catalogStatus: "error" });
            rerender({ catalogStatus: "loading" });
            expect(screen.getByRole("status")).toHaveTextContent("Loading models…");
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            expect(screen.queryByRole("button", { name: "Retry loading models" })).not.toBeInTheDocument();
            expect(screen.queryByText("No models found")).not.toBeInTheDocument();
            rerender({ catalogStatus: "ready", models });
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            expect(screen.queryByRole("status")).not.toBeInTheDocument();
            expect(screen.getByRole("button", { name: /Model One/ })).toBeInTheDocument();
        });

        it("distinguishes a successful empty response from failure", () => {
            renderPicker(isMobile, { catalogStatus: "ready" });
            expect(screen.getByText("No models found")).toBeInTheDocument();
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            expect(screen.queryByRole("button", { name: "Retry loading models" })).not.toBeInTheDocument();
        });

        it("explains when the Agent does not support model lists", () => {
            renderPicker(isMobile, { catalogStatus: "unsupported" });
            expect(screen.getByRole("alert")).toHaveTextContent("Model list is not supported");
            expect(screen.getByText("Update the Agent to load and select models.")).toBeInTheDocument();
            expect(screen.queryByText("No models found")).not.toBeInTheDocument();
            expect(screen.queryByRole("button", { name: "Retry loading models" })).not.toBeInTheDocument();
        });

        it("does not claim the catalog is empty before a session is selected", () => {
            renderPicker(isMobile, { catalogStatus: "idle" });
            expect(screen.getByRole("status")).toHaveTextContent("Select a session to load models.");
            expect(screen.queryByText("No models found")).not.toBeInTheDocument();
        });

        it("preserves loaded models and warns when a refresh fails", async () => {
            const { onRetry, rerender } = renderPicker(isMobile, { catalogStatus: "loading", models });
            expect(screen.getByRole("status")).toHaveTextContent("Refreshing models…");
            expect(screen.getByRole("button", { name: /Model One/ })).toBeInTheDocument();
            rerender({ catalogStatus: "error" });
            expect(screen.getByRole("alert")).toHaveTextContent("The last loaded list is shown.");
            expect(screen.getByRole("button", { name: /Model One/ })).toBeInTheDocument();
            await userEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
            expect(onRetry).toHaveBeenCalledTimes(1);
        });
    });
}
