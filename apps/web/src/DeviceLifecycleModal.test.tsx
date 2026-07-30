import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DeviceLifecycleModal } from "./DeviceLifecycleModal";

const first = { id: "dev_1", name: "First Mac", online: false, revoked: false, createdAt: "" };
const second = { id: "dev_2", name: "Second Mac", online: false, revoked: false, createdAt: "" };

function Harness() {
  const [action, setAction] = useState<"delete" | null>("delete");
  const [target, setTarget] = useState<typeof first | null>(first);
  const [error, setError] = useState("");
  return <>
    <button onClick={() => setTarget(second)}>Switch target</button>
    <button onClick={() => setError("request failed")}>Fail request</button>
    <button onClick={() => { setAction(null); setTarget(null); }}>Close programmatically</button>
    <button onClick={() => { setTarget(second); setAction("delete"); }}>Reopen</button>
    <DeviceLifecycleModal action={action} busy={false} error={error} newToken="" onClose={() => setAction(null)} onDelete={() => undefined} onRotate={() => undefined} target={target} />
  </>;
}

describe("DeviceLifecycleModal confirmation", () => {
  it("resets on target and programmatic closure, while retaining the same-target value on failure", async () => {
    const user = userEvent.setup();
    render(<MantineProvider><Harness /></MantineProvider>);
    const input = await screen.findByRole("textbox", { name: "Confirm device name" });
    await user.type(input, "First Mac");
    await user.click(screen.getByRole("button", { name: "Fail request" }));
    expect(input).toHaveValue("First Mac");

    await user.click(screen.getByRole("button", { name: "Switch target" }));
    expect(await screen.findByRole("textbox", { name: "Confirm device name" })).toHaveValue("");
    await user.type(screen.getByRole("textbox", { name: "Confirm device name" }), "Second Mac");
    await user.click(screen.getByRole("button", { name: "Close programmatically" }));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    expect(await screen.findByRole("textbox", { name: "Confirm device name" })).toHaveValue("");
  });
});
