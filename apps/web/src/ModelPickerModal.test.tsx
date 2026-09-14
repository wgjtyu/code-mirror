import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { ModelPickerModal } from "./ModelPickerModal";
import { ModelInfo } from "./api";
import { MobileOverlayProvider } from "./useMobileOverlayHistory";

const models: ModelInfo[] = [
  {
    key: "prov1/model-a",
    name: "Model A",
    modelID: "model-a",
    providerID: "prov1",
    providerName: "Provider One",
    context: 128000,
    output: 4096,
    attachment: true,
    reasoning: false,
    toolCall: true,
    temperature: true,
    inputModalities: ["text"],
    status: "stable",
  },
  {
    key: "prov2/model-b",
    name: "Model B",
    modelID: "model-b",
    providerID: "prov2",
    providerName: "Provider Two",
    context: 32000,
    output: 2048,
    attachment: false,
    reasoning: true,
    toolCall: false,
    temperature: false,
  },
];

function renderPicker(isMobile: boolean, selectedModelKey = "prov1/model-a", disabled = false, thinkingLevelEnabled = false) {
  const onChange = vi.fn();
  const onClose = vi.fn();
  render(
    <MantineProvider>
      <MobileOverlayProvider isMobile={isMobile}>
        <ModelPickerModal
          disabled={disabled}
          models={models}
          onChange={onChange}
          onClose={onClose}
          opened
          selectedModelKey={selectedModelKey}
          thinkingLevel="medium"
          thinkingLevelEnabled={thinkingLevelEnabled}
        />
      </MobileOverlayProvider>
    </MantineProvider>,
  );
  return { onChange, onClose };
}

async function showAllModels() {
  await userEvent.click(screen.getByRole("button", { name: /All models/ }));
}

describe("ModelPickerModal", () => {
  it("renders desktop list with provider rail and results", () => {
    renderPicker(false);
    expect(screen.getByText("Choose model")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /All models/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Model A/ })).toBeInTheDocument();
  });

  it("confirms selection when different model chosen", async () => {
    const { onChange, onClose } = renderPicker(false);
    await showAllModels();
    await userEvent.click(screen.getByRole("button", { name: /Model B/ }));
    await userEvent.click(screen.getByRole("button", { name: "Use selected model" }));
    expect(onChange).toHaveBeenCalledWith("prov2/model-b", undefined);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("selects a thinking level together with a Pi reasoning model", async () => {
    const { onChange } = renderPicker(false, "prov1/model-a", false, true);
    await showAllModels();
    await userEvent.click(screen.getByRole("button", { name: /Model B/ }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Thinking level" }), "high");
    await userEvent.click(screen.getByRole("button", { name: "Use selected model" }));
    expect(onChange).toHaveBeenCalledWith("prov2/model-b", "high");
  });

  it("forces thinking off for a Pi model without reasoning support", async () => {
    const { onChange } = renderPicker(false, "prov2/model-b", false, true);
    await showAllModels();
    await userEvent.click(screen.getByRole("button", { name: /Model A/ }));
    expect(screen.getByRole("combobox", { name: "Thinking level" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Use selected model" }));
    expect(onChange).toHaveBeenCalledWith("prov1/model-a", "off");
  });

  it("closes without change when draft equals selected", async () => {
    const { onChange, onClose } = renderPicker(false);
    await userEvent.click(screen.getByRole("button", { name: /Model A/ }));
    await userEvent.click(screen.getByRole("button", { name: "Use selected model" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("provides a close button with correct aria-label", () => {
    renderPicker(false);
    expect(screen.getByRole("button", { name: "Close model picker" })).toBeInTheDocument();
  });

  it("allows a viewer to inspect the desktop catalog without confirming", async () => {
    const { onChange } = renderPicker(false, "prov1/model-a", true);
    await showAllModels();
    await userEvent.click(screen.getByRole("button", { name: /Model B/ }));
    expect(screen.getByRole("button", { name: "Use selected model" })).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("filters models by search query", async () => {
    renderPicker(false);
    await showAllModels();
    await userEvent.type(screen.getByRole("textbox", { name: "Search models" }), "Model B");
    expect(screen.getByRole("button", { name: /Model B/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Model A/ })).not.toBeInTheDocument();
  });

  describe("mobile layout", () => {
    it("renders mobile shell class and fullscreen structure", () => {
      renderPicker(true);
      const modal = document.querySelector(".model-picker-modal-mobile");
      expect(modal).toBeInTheDocument();
      expect(document.querySelector(".model-picker-mobile-shell")).toBeInTheDocument();
      expect(document.querySelector(".model-picker-mobile-top")).toBeInTheDocument();
      expect(document.querySelector(".model-picker-footer-mobile")).toBeInTheDocument();
    });

    it("renders provider filter as horizontal rail (no nested scroll panel)", () => {
      renderPicker(true);
      const rail = document.querySelector(".model-provider-rail-mobile");
      expect(rail).toBeInTheDocument();
      expect(rail?.getAttribute("role")).toBe("list");
      expect(document.querySelector(".model-provider-rail")).not.toBeInTheDocument();
      expect(document.querySelector(".model-picker-grid")).not.toBeInTheDocument();
    });

    it("renders a single scroll area for model results (no nested rail/results scroll)", () => {
      renderPicker(true);
      expect(document.querySelector(".model-picker-mobile-scroll")).toBeInTheDocument();
      expect(document.querySelector(".model-picker-grid")).not.toBeInTheDocument();
      expect(document.querySelectorAll(".model-picker-modal-mobile .mantine-ScrollArea-root").length).toBe(1);
    });

    it("keeps selection and confirm flow on mobile", async () => {
      const { onChange } = renderPicker(true, "prov1/model-a");
      await showAllModels();
      await userEvent.click(screen.getByRole("button", { name: /Model B/ }));
      await userEvent.click(screen.getByRole("button", { name: "Use selected model" }));
      expect(onChange).toHaveBeenCalledWith("prov2/model-b", undefined);
    });

    it("keeps mobile confirmation disabled in display-only mode", async () => {
      const { onChange } = renderPicker(true, "prov1/model-a", true);
      await showAllModels();
      await userEvent.click(screen.getByRole("button", { name: /Model B/ }));
      expect(screen.getByRole("button", { name: "Use selected model" })).toBeDisabled();
      expect(onChange).not.toHaveBeenCalled();
    });

    it("applies safe area padding to mobile footer", () => {
      renderPicker(true);
      const footer = document.querySelector(".model-picker-footer-mobile");
      expect(footer).toBeInTheDocument();
      const style = window.getComputedStyle(footer!);
      expect(style.paddingBottom).toBeDefined();
    });
  });
});
