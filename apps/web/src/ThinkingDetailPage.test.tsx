import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router";
import type { MessageBundle } from "./api";
import { ThinkingDetailPage } from "./ThinkingDetailPage";
import { useWebStore } from "./store";

vi.mock("./ConsoleContext", () => ({
    useConsoleContext: () => ({ isMobileConsole: true }),
}));

vi.mock("./StandalonePage", () => ({
    StandalonePage: ({ title, children }: { title: string; children: React.ReactNode }) => (
        <section>
            <h1>{title}</h1>
            {children}
        </section>
    ),
}));

const message: MessageBundle = {
    info: { id: "pim_1", role: "assistant", time: Date.parse("2026-01-01T00:00:00Z") },
    parts: [{ id: "pim_1:reasoning", type: "reasoning", text: "Check the cache before the answer." }],
};

beforeEach(() => {
    useWebStore.setState({
        selectedDeviceId: "dev_1",
        selectedSessionId: "ses_1",
        messages: [message],
        messagesBySessionKey: { "dev_1:ses_1": [message] },
    });
});

function renderPage(partId = "pim_1:reasoning") {
    const path = `/devices/dev_1/projects/proj_1/sessions/ses_1/thinking/pim_1/${encodeURIComponent(partId)}`;
    return render(
        <MantineProvider>
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route
                        path="/devices/:deviceId/projects/:projectId/sessions/:sessionId/thinking/:messageId/:partId"
                        element={<ThinkingDetailPage />}
                    />
                </Routes>
            </MemoryRouter>
        </MantineProvider>,
    );
}

describe("ThinkingDetailPage", () => {
    it("renders the reasoning content from the routed part", () => {
        renderPage();
        expect(screen.getByText("Check the cache before the answer.")).toBeInTheDocument();
    });

    it("shows an empty state when the reasoning part is unavailable", () => {
        renderPage("pim_1:missing");
        expect(screen.getByText("Thinking not available")).toBeInTheDocument();
    });
});
