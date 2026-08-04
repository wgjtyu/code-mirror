import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { ProjectPanel } from "./ProjectPanel";

const baseProps = {
  busy: false,
  canRestartServe: true,
  currentPath: "/workspace/app",
  onOpen: vi.fn(),
  onPathChange: vi.fn(),
  onRefreshProjects: vi.fn(),
  onRestartServe: vi.fn(),
  onSelectProject: vi.fn(),
  onShareProject: vi.fn(),
  projectStatusByPath: {},
  projects: [],
  projectResourcesByDirectory: {},
  selectedDeviceId: "dev_1",
};

describe("ProjectPanel", () => {
  it("uses Project by default and accepts a custom title", () => {
    const { rerender } = render(<MantineProvider><ProjectPanel {...baseProps} /></MantineProvider>);
    expect(screen.getByRole("heading", { name: "Project" })).toBeInTheDocument();

    rerender(<MantineProvider><ProjectPanel {...baseProps} title="Mac" /></MantineProvider>);
    expect(screen.getByRole("heading", { name: "Mac" })).toBeInTheDocument();
  });

  it("restarts the current opencode serve", async () => {
    const onRestartServe = vi.fn();
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} onRestartServe={onRestartServe} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Restart serve" }));

    expect(onRestartServe).toHaveBeenCalledTimes(1);
  });

  it("disables restart without a selected device", () => {
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} selectedDeviceId="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });

  it("does not disable restart from an empty project path alone", () => {
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} currentPath="" />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeEnabled();
  });

  it("disables restart without device-level operate capability", () => {
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} canRestartServe={false} />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeDisabled();
  });

  it("enables restart for owner/operator/legacy device capability", () => {
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} currentPath="" canRestartServe />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Restart serve" })).toBeEnabled();
  });

  it("renders an accessible optional back action", async () => {
    const onBack = vi.fn();
    render(
      <MantineProvider>
        <ProjectPanel {...baseProps} onBack={onBack} />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Back to devices" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("does not render the back action without a callback", () => {
    render(<MantineProvider><ProjectPanel {...baseProps} /></MantineProvider>);
    expect(screen.queryByRole("button", { name: "Back to devices" })).not.toBeInTheDocument();
  });

  it("keeps the refresh indicator slot mounted as refreshing changes", () => {
    const { container, rerender } = render(<MantineProvider><ProjectPanel {...baseProps} /></MantineProvider>);
    const slot = container.querySelector(".refresh-indicator-slot");

    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing projects")).not.toBeInTheDocument();

    rerender(<MantineProvider><ProjectPanel {...baseProps} refreshing /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "true");
    expect(slot).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByLabelText("Refreshing projects")).toBeInTheDocument();

    rerender(<MantineProvider><ProjectPanel {...baseProps} /></MantineProvider>);
    expect(container.querySelector(".refresh-indicator-slot")).toBe(slot);
    expect(slot).toHaveAttribute("data-refreshing", "false");
    expect(slot).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByLabelText("Refreshing projects")).not.toBeInTheDocument();
  });
});
