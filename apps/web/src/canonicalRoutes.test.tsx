import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router";
import { ChatPanel } from "./ChatPanel";
import { mockFetch, renderApp, resetStore, user } from "./App.testUtils";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("max-width: 48em"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

const canonicalMobileMocks = [
  { path: "/api/me", body: user("alice", "member") },
  { path: "/api/devices", body: { devices: [{ id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" }] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/project", body: { ok: true, status: 200, body: [{ id: "proj_1", worktree: "/app", vcs: "git", lastActivityAt: "2026-06-24T00:00:00Z" }] } },
  { path: "/api/shares/mine", body: { projects: [], sessions: [] } },
  { path: "/api/resources/projects", body: { projects: [
    { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" },
  ] } },
  { path: "/api/resources/projects/projmeta_dev_1_app", body: { id: "projmeta_dev_1_app", deviceId: "dev_1", ownerUserId: "usr_test", directory: "/app", opencodeProjectId: "proj_1", title: "app", createdAt: "", updatedAt: "" } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session", body: { ok: true, status: 200, body: [{ id: "ses_1", title: "Build", directory: "/app" }] } },
  { path: "/api/resources/sessions", body: { sessions: [
    { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" },
  ] } },
  { path: "/api/resources/sessions/ses_1", body: { id: "ses_1", deviceId: "dev_1", projectId: "projmeta_dev_1_app", ownerUserId: "usr_test", directory: "/app", seenAt: "" } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/message", body: { ok: true, status: 200, body: [] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1/todo", body: { ok: true, status: 200, body: [
    { id: "todo_1", content: "First task", status: "completed", priority: "high" },
  ] } },
  { path: "/api/devices/dev_1/opencode", requestBodyPath: "/cm/model-limits", body: { ok: true, status: 200, body: {} } },
];

describe("Canonical chat -> detail navigation", () => {
  it("todo link uses canonical nested path on mobile (not legacy /sessions/)", () => {
    render(
      <MantineProvider>
        <MemoryRouter>
          <ChatPanel
            busy={false}
            canPrintMessage={() => true}
            attachmentsDisabled={false}
            contextUsage={null}
            currentSessionPermissionCount={0}
            currentSessionQuestionCount={0}
            deviceId="dev_1"
            disabled={false}
            eventState="live"
            handlePromptKeyDown={vi.fn()}
            messageBlocks={() => []}
            messageViewport={createRef<HTMLDivElement>()}
            hasOlderMessages={false}
            messagesLoading={false}
            messages={[]}
            models={[]}
            modelSelectDisabled
            olderMessagesLoading={false}
            onAgentChange={vi.fn()}
            onAttachmentsChange={vi.fn()}
            onLoadOlderMessages={vi.fn()}
            onModelChange={vi.fn()}
            onPrintMessage={vi.fn()}
            onPromptChange={vi.fn()}
            onScrollMessagesToEnd={vi.fn()}
            onStopSession={vi.fn()}
            onSubmit={vi.fn()}
            projectId="proj_1"
            prompt=""
            promptAttachments={[]}
            promptAgent="build"
            promptInputRef={createRef<HTMLTextAreaElement>()}
            readOnlyNotice=""
            selectedSession={{ id: "ses_1", title: "Build" }}
            selectedModelKey=""
            sendShortcut="shift-enter"
            sendShortcutLabel={() => "Shift Enter"}
            sessionStatus="idle"
            sessionStatusDetail={{ type: "idle" }}
            stopSessionBusy={false}
            stopSessionDisabled={false}
            isMobileConsole
            todos={[
              { id: "todo_1", content: "First task", status: "completed", priority: "high" },
            ]}
          />
        </MemoryRouter>
      </MantineProvider>,
    );

    const todoLink = screen.getByRole("button", { name: /Todo progress/ });
    expect(todoLink).toHaveAttribute("href", "/devices/dev_1/projects/proj_1/sessions/ses_1/todos");
    expect(todoLink).not.toHaveAttribute("href", expect.stringMatching(/^\/sessions\//));
  });

  it("back button on canonical todos returns to canonical chat", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_1",
      sessions: [{ id: "ses_1", title: "Build app", directory: "/app" }],
      todosBySessionKey: {
        "dev_1:ses_1": [
          { id: "todo_1", content: "Task one", status: "in_progress", priority: "high" },
        ],
      },
    });
    mockFetch(canonicalMobileMocks, { matchByPath: true });
    renderApp("/devices/dev_1/projects/projmeta_dev_1_app/sessions/ses_1/todos");

    expect(await screen.findByRole("heading", { name: /Todos/, level: 1 })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.queryByRole("heading", { name: /Todos/, level: 1 })).not.toBeInTheDocument();
  });
});
