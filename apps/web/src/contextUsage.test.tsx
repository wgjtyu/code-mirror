import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { ContextUsageBadge } from "./contextUsage";

const usage = { used: 100, limit: 200, percent: 50 };

function renderBadge(props: Partial<Parameters<typeof ContextUsageBadge>[0]> = {}) {
  return render(
    <MantineProvider>
      <ContextUsageBadge usage={usage} {...props} />
    </MantineProvider>,
  );
}

describe("ContextUsageBadge compaction action", () => {
  it("triggers compaction when the context ring is clicked", async () => {
    const onCompact = vi.fn();
    renderBadge({ onCompact });
    const button = screen.getByRole("button", { name: /Click to compact context/ });
    await userEvent.click(button);
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it("disables compaction while another action is pending", async () => {
    const onCompact = vi.fn();
    renderBadge({ onCompact, compactDisabled: true, compactDisabledReason: "Wait for the session to become idle." });
    const button = screen.getByRole("button", { name: /Wait for the session to become idle/ });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("shows a busy state while compaction runs", () => {
    renderBadge({ onCompact: () => undefined, compacting: true });
    const button = screen.getByRole("button", { name: /Compacting context/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  it("keeps the context ring non-interactive without an action", () => {
    renderBadge();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Context 100/)).toBeInTheDocument();
  });
});
