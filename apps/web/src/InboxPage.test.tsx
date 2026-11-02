import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { InboxPage } from "./InboxPage";
import { ConsoleProvider, type ConsoleContextValue } from "./ConsoleContext";
import type { PendingPiApproval } from "./store";

const approval: PendingPiApproval = {
    id: "pia_1",
    deviceId: "dev_1",
    projectPath: "/workspace/app",
    sessionId: "native_1",
    tool: "write",
    path: "/workspace/app/file.ts",
    createdAt: "2026-08-21T09:00:00Z",
};

vi.mock("./StandalonePage", () => ({
    StandalonePage: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}));

function LocationProbe() {
    const location = useLocation();
    const returnTo = (location.state as { returnTo?: string } | null)?.returnTo;
    return <div data-testid="location">{JSON.stringify({ pathname: location.pathname, search: location.search, returnTo })}</div>;
}

function renderInbox(isMobileConsole: boolean) {
    const contextValue = {
        isMobileConsole,
        refreshPiApprovals: vi.fn().mockResolvedValue(true),
        inboxProps: {
            count: 1,
            piApprovals: [approval],
            inboxHistory: [],
            projectResources: [],
            sessionProjectIndex: {},
            canRespondPiApproval: () => true,
            onRespondPiApproval: vi.fn(),
        },
    } as unknown as ConsoleContextValue;
    return render(
        <MantineProvider>
            <MemoryRouter initialEntries={["/inbox"]}>
                <ConsoleProvider value={contextValue}>
                    <InboxPage />
                    <LocationProbe />
                </ConsoleProvider>
            </MemoryRouter>
        </MantineProvider>,
    );
}

describe("InboxPage approval entry", () => {
    it("navigates to the approval page on mobile", async () => {
        renderInbox(true);

        await userEvent.click(screen.getByRole("button", { name: "Review request" }));

        expect(screen.getByTestId("location").textContent).toBe(JSON.stringify({
            pathname: "/inbox/dev_1/pi-approval/pia_1",
            search: "?projectPath=%2Fworkspace%2Fapp&sessionId=native_1",
            returnTo: "/inbox",
        }));
        expect(screen.queryByTestId("inbox-modal-close-button")).not.toBeInTheDocument();
    });

    it("opens the manual dialog on desktop", async () => {
        renderInbox(false);

        await userEvent.click(screen.getByRole("button", { name: "Review request" }));

        expect(await screen.findByTestId("inbox-modal-close-button")).toBeInTheDocument();
        expect(screen.getByTestId("location").textContent).toContain('"pathname":"/inbox"');
    });
});
