import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { MessageList } from "./MessageList";

describe("MessageList", () => {
  it("treats null messages as empty", () => {
    render(
      <MantineProvider>
        <MessageList loading={false} messages={null as never} viewportRef={createRef<HTMLDivElement>()} renderBlocks={() => []} />
      </MantineProvider>,
    );

    expect(screen.getByText("No messages in this view")).toBeInTheDocument();
  });
});
