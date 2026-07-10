import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { NavbarSharedContent, NavbarSharedPopover } from "./NavbarShared";

describe("NavbarShared", () => {
  it("opens a resource and triggers onItemActivated", async () => {
    const onOpen = vi.fn();
    const onItemActivated = vi.fn();
    render(
      <MantineProvider>
        <NavbarSharedContent
          deviceNames={{}}
          projects={[
            {
              id: "p_1",
              deviceId: "dev_1",
              ownerUserId: "u_1",
              directory: "/workspace/app",
              title: "App",
              createdAt: "1",
              updatedAt: "1",
            },
          ]}
          sessions={[]}
          ownedProjects={[]}
          ownedSessions={[]}
          onOpenProject={onOpen}
          onOpenSession={vi.fn()}
          onManageProject={vi.fn()}
          onManageSession={vi.fn()}
          onItemActivated={onItemActivated}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "App" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "p_1" }));
    expect(onItemActivated).toHaveBeenCalledOnce();
  });

  it("renders the popover entry button label reflecting the share count", () => {
    render(
      <MantineProvider>
        <NavbarSharedPopover
          deviceNames={{}}
          projects={[
            { id: "p_1", deviceId: "dev_1", ownerUserId: "u_1", directory: "/workspace/app", createdAt: "1", updatedAt: "1" },
          ]}
          sessions={[]}
          ownedProjects={[]}
          ownedSessions={[]}
          onOpenProject={vi.fn()}
          onOpenSession={vi.fn()}
          onManageProject={vi.fn()}
          onManageSession={vi.fn()}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Shares(1)" })).toBeInTheDocument();
  });
});
