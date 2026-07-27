import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { InboxInteractionModal } from "./InboxInteractionModal";
import { InboxInteraction } from "./inboxPresentation";

describe("InboxInteractionModal", () => {
  const interaction = { kind: "permission" as const, item: { id: "p1", deviceId: "d1", projectPath: "/p", sessionID: "s1", title: "Approve", createdAt: 1 } };

  it("disables Later while the active response is busy", () => {
    render(
      <MantineProvider>
        <InboxInteractionModal
          interaction={interaction}
          answeringQuestionId=""
          approvingPermissionAction={{ id: "p1", response: "once" }}
          projectResources={[]}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          pendingQueueCount={0}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onLater={vi.fn()}
          dismissDisabled
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId("inbox-modal-later-button")).toBeDisabled();
  });

  it("closes when Later is clicked", async () => {
    const user = userEvent.setup();
    const onLater = vi.fn();
    function Harness() {
      const [activeInteraction, setActiveInteraction] = useState<InboxInteraction | null>(interaction);
      return (
        <InboxInteractionModal
          interaction={activeInteraction}
          answeringQuestionId=""
          approvingPermissionAction={null}
          projectResources={[]}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          pendingQueueCount={0}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
          onLater={() => {
            onLater();
            setActiveInteraction(null);
          }}
        />
      );
    }
    render(
      <MantineProvider>
        <Harness />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Close inbox interaction" })).toBeInTheDocument();
    await user.click(screen.getByTestId("inbox-modal-later-button"));
    expect(onLater).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
