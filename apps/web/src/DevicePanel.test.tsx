import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { DeviceSummary } from "./DevicePanel";
import type { Device } from "./api";

const baseDevice: Device = {
  id: "dev_1",
  name: "Mac Studio",
  revoked: false,
  online: true,
  createdAt: "",
};

describe("DeviceSummary backend badge", () => {
  it("renders Pi for a pi backend", () => {
    render(
      <MantineProvider>
        <DeviceSummary device={{ ...baseDevice, backendKind: "pi" }} shared={false} />
      </MantineProvider>,
    );
    expect(screen.getByText("Pi")).toBeTruthy();
  });

  it("interprets a missing backend as OpenCode", () => {
    render(
      <MantineProvider>
        <DeviceSummary device={baseDevice} shared={false} />
      </MantineProvider>,
    );
    expect(screen.getByText("OpenCode")).toBeTruthy();
  });

  it("renders both OpenCode and Pi for a hybrid backend", () => {
    render(
      <MantineProvider>
        <DeviceSummary device={{ ...baseDevice, backendKind: "hybrid" }} shared={false} />
      </MantineProvider>,
    );
    expect(screen.getByText("OpenCode")).toBeTruthy();
    expect(screen.getByText("Pi")).toBeTruthy();
  });
});
