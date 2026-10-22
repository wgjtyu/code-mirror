import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import type { MessageBundle } from "./api";
import { messageGroupSegments } from "./messageRendering";

const compaction: MessageBundle = {
  info: { id: "pim_compact", role: "compaction", time: Date.parse("2026-01-01T00:00:00Z") },
  parts: [{ id: "pim_compact:compaction", type: "compaction", summary: "## Goal\nShip the compacted session support.", tokensBefore: 12_000 }],
};

function renderCompaction() {
  const segments = messageGroupSegments([compaction], "dev_1", "proj_1", "/work/proj", "ses_1");
  return render(<MantineProvider>{segments.map((segment) => segment.node)}</MantineProvider>);
}

describe("compaction rendering", () => {
  it("keeps the summary collapsed until the reader expands it", async () => {
    renderCompaction();
    expect(screen.getByText("Context compacted")).toBeInTheDocument();
    expect(screen.getByText("Earlier context summarized from 12K tokens")).toBeInTheDocument();
    expect(screen.queryByText("Ship the compacted session support.")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Expand compaction summary" }));
    expect(screen.getByText("Ship the compacted session support.")).toBeInTheDocument();
  });
});
