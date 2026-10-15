import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { InboxInteractionModal, InboxManualApprovalDialog } from "./InboxInteractionModal";
import { InboxInteraction } from "./inboxPresentation";
import type { NavbarInboxContentProps } from "./NavbarInbox";

describe("InboxInteractionModal", () => {
  const interaction = { kind: "permission" as const, item: { id: "p1", deviceId: "d1", projectPath: "/p", sessionID: "s1", title: "Approve", createdAt: 1 } };

  const baseModalProps = {
    answeringQuestionId: "",
    projectResources: [],
    opencodeProjects: [],
    sessionProjectIndex: {},
    pendingQueueCount: 0,
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onLater: vi.fn(),
  };

  it("disables Later while the active response is busy", () => {
    render(
      <MantineProvider>
        <InboxInteractionModal
          {...baseModalProps}
          interaction={interaction}
          approvingPermissionAction={{ id: "p1", response: "once" }}
          onRespondPermission={vi.fn()}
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

  it("responds to permission via 1/2/3 keyboard shortcuts inside the modal", () => {
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider>
        <InboxInteractionModal
          {...baseModalProps}
          interaction={interaction}
          approvingPermissionAction={null}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "2" });

    expect(onRespondPermission).toHaveBeenCalledTimes(1);
    expect(onRespondPermission).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p1" }),
      "always",
    );
  });

  it("suppresses shortcuts while a permission response is busy", () => {
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider>
        <InboxInteractionModal
          {...baseModalProps}
          interaction={interaction}
          approvingPermissionAction={{ id: "p1", response: "once" }}
          onRespondPermission={onRespondPermission}
          dismissDisabled
        />
      </MantineProvider>,
    );

    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "3" });
    expect(onRespondPermission).not.toHaveBeenCalled();
  });

  it("does not trigger permission response on digit keys for question interactions", () => {
    const onRespondPermission = vi.fn();
    const questionInteraction: InboxInteraction = {
      kind: "question",
      item: {
        id: "q1",
        deviceId: "d1",
        projectPath: "/p",
        sessionID: "s1",
        questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }],
        createdAt: 1,
      },
    };
    render(
      <MantineProvider>
        <InboxInteractionModal
          {...baseModalProps}
          interaction={questionInteraction}
          approvingPermissionAction={null}
          onRespondPermission={onRespondPermission}
        />
      </MantineProvider>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "2" });
    fireEvent.keyDown(window, { key: "3" });
    expect(onRespondPermission).not.toHaveBeenCalled();
  });
});

describe("InboxManualApprovalDialog", () => {
  const permission = { id: "p1", deviceId: "d1", projectPath: "/p", sessionID: "s1", title: "Approve", createdAt: 1 };

  const inboxProps: NavbarInboxContentProps = {
    count: 1,
    questions: [],
    permissions: [permission],
    inboxHistory: [],
    projectResources: [],
    answeringQuestionId: "",
    approvingPermissionAction: null,
    opencodeProjects: [],
    sessionProjectIndex: {},
    onRespondQuestion: vi.fn(),
    onRejectQuestion: vi.fn(),
    onRespondPermission: vi.fn(),
  };

  it("shows the approval actions and a Close button without the queue badge", async () => {
    const onClose = vi.fn();
    render(
      <MantineProvider>
        <InboxManualApprovalDialog interaction={{ kind: "permission", item: permission }} inboxProps={inboxProps} onClose={onClose} />
      </MantineProvider>,
    );

    expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Always allow" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument();
    expect(screen.queryByTestId("inbox-modal-queue-badge")).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId("inbox-modal-close-button"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("responds to the permission from the dialog", async () => {
    const onRespondPermission = vi.fn();
    render(
      <MantineProvider>
        <InboxManualApprovalDialog
          interaction={{ kind: "permission", item: permission }}
          inboxProps={{ ...inboxProps, onRespondPermission }}
          onClose={vi.fn()}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(onRespondPermission).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }), "once");
  });

  it("closes when the pending item disappears", async () => {
    function Harness() {
      const [permissions, setPermissions] = useState([permission]);
      return (
        <>
          <button onClick={() => setPermissions([])}>remove</button>
          <InboxManualApprovalDialog
            interaction={{ kind: "permission", item: permission }}
            inboxProps={{ ...inboxProps, permissions }}
            onClose={vi.fn()}
          />
        </>
      );
    }
    render(
      <MantineProvider>
        <Harness />
      </MantineProvider>,
    );

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "remove" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});
