import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { MessageBundle } from "./api";
import { SessionTokenSpeedPopover } from "./SessionTokenSpeedPopover";
import { formatLocalTime } from "./timeUtils";

const messages: MessageBundle[] = [
  { info: { id: "pim_u", role: "user", time: 1 }, parts: [] },
  { info: { id: "pim_a", role: "assistant", time: 2, outputTokens: 10, outputTokensPerSecond: 5 }, parts: [] },
  { info: { id: "pim_b", role: "assistant", time: 3, outputTokens: 120, outputTokensPerSecond: 30 }, parts: [] },
];

function renderPopover(bundles: MessageBundle[]) {
  return render(
    <MantineProvider>
      <SessionTokenSpeedPopover messages={bundles} />
    </MantineProvider>,
  );
}

describe("SessionTokenSpeedPopover", () => {
  it("shows the session average and per-turn details on click", async () => {
    renderPopover(messages);
    const trigger = screen.getByRole("button", { name: /Session average token speed 22 tokens per second across 2 turns/ });
    expect(trigger).toHaveTextContent("avg 22 tok/s");
    expect(screen.queryByText("Turn 1")).not.toBeInTheDocument();

    await userEvent.click(trigger);

    expect(await screen.findByText("Session average 21.7 tok/s · 2 turns · 130 output tokens")).toBeInTheDocument();
    // 最新一轮排在最前，并展示每轮完成时刻。
    expect(screen.getByText("Turn 2")).toBeInTheDocument();
    expect(screen.getByText("120 tokens · 30 tok/s")).toBeInTheDocument();
    expect(screen.getByText(`Completed ${formatLocalTime(4003, { seconds: true })}`)).toBeInTheDocument();
    expect(screen.getByText("10 tokens · 5.0 tok/s")).toBeInTheDocument();
    expect(screen.getByText(`Completed ${formatLocalTime(2002, { seconds: true })}`)).toBeInTheDocument();
  });

  it("renders nothing without measured turns", () => {
    renderPopover([{ info: { id: "pim_a", role: "assistant", time: 1 }, parts: [] }]);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
