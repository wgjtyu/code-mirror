import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { NavbarInboxPopover } from "./NavbarInbox";

describe("NavbarInboxPopover", () => {
  it("shows recent handled interactions as read-only history", async () => {
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={0}
          questions={[]}
          permissions={[]}
          inboxHistory={[
            {
              id: "permission:perm_1",
              kind: "permission",
              item: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", title: "Approve write", createdAt: 1 },
              response: "once",
              respondedAt: 2,
            },
            {
              id: "question:q_1",
              kind: "question",
              item: {
                id: "q_1",
                deviceId: "dev_1",
                projectPath: "/workspace/app",
                sessionID: "ses_1",
                questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "Alpha" }] }],
                createdAt: 1,
              },
              answers: [["A"]],
              respondedAt: 3,
            },
          ]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={vi.fn()}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Inbox(0)" }));

    expect(await screen.findByText("Recent interactions")).toBeInTheDocument();
    expect(screen.getByText("Allowed once")).toBeInTheDocument();
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit answer" })).not.toBeInTheDocument();
  });

  it("accepts custom text input without crashing and includes it in onRespondQuestion", async () => {
    const onRespondQuestion = vi.fn();
    render(
      <MantineProvider>
        <NavbarInboxPopover
          count={1}
          questions={[
            {
              id: "q_custom_1",
              deviceId: "dev_1",
              projectPath: "/workspace/app",
              sessionID: "ses_1",
              questions: [
                {
                  question: "Enter something",
                  header: "Custom",
                  options: [{ label: "OptionA", description: "Alpha" }],
                  custom: true,
                },
              ],
              createdAt: 1,
            },
          ]}
          permissions={[]}
          inboxHistory={[]}
          projectResources={[]}
          answeringQuestionId=""
          approvingPermissionAction={null}
          opencodeProjects={[]}
          sessionProjectIndex={{}}
          onRespondQuestion={onRespondQuestion}
          onRejectQuestion={vi.fn()}
          onRespondPermission={vi.fn()}
        />
      </MantineProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Inbox(1)" }));

    const customInput = await screen.findByLabelText("Custom answer");
    await userEvent.type(customInput, "my custom text");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Submit answer", hidden: true })).not.toBeDisabled();
    });

    await userEvent.click(screen.getByRole("button", { name: "Submit answer", hidden: true }));

    expect(onRespondQuestion).toHaveBeenCalledTimes(1);
    expect(onRespondQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ id: "q_custom_1" }),
      [["my custom text"]],
    );
  });
});
