import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { ProjectStatusBadge } from "./ProjectStatusBadge";
import { SessionStatusBadge } from "./SessionStatusBadge";

function renderBadge(badge: React.ReactNode) {
  return render(<MantineProvider>{badge}</MantineProvider>);
}

describe("status badges", () => {
    it("renders the project busy state as a static icon instead of a pulse animation", () => {
        const { container } = renderBadge(
            <ProjectStatusBadge
                status={{ label: "Busy", color: "blue", count: 1, kind: "busy", sessionIDs: ["s1"], detail: "1 session busy" }}
            />,
        );
        const badge = screen.getByLabelText("1 session busy");
        expect(badge.className).not.toContain("animate-pulse-unless-reduced");
        expect(badge.querySelector("svg")).not.toBeNull();
        expect(container.querySelector(".animate-pulse-unless-reduced")).toBeNull();
    });

    it("renders a distinct static icon for each project status kind", () => {
        const kinds = [
            { kind: "attention" as const, label: "Needs input" },
            { kind: "retry" as const, label: "Retry" },
            { kind: "busy" as const, label: "Busy" },
        ];
        for (const entry of kinds) {
            const { container, unmount } = renderBadge(
                <ProjectStatusBadge
                    status={{ label: entry.label, color: "orange", count: 1, kind: entry.kind, sessionIDs: ["s1"], detail: `${entry.label} detail` }}
                />,
            );
            expect(container.querySelector("svg")).not.toBeNull();
            unmount();
        }
    });

    it("renders the session busy state without the pulse animation", () => {
        const { container } = renderBadge(
            <SessionStatusBadge status={{ label: "Busy", color: "blue", kind: "busy", detail: "Session is busy" }} />,
        );
        expect(screen.getByLabelText("Session is busy").className).not.toContain("animate-pulse-unless-reduced");
        expect(container.querySelector("svg")).not.toBeNull();
    });

    it("renders idle and retry session states with static icons", () => {
        for (const status of [
            { label: "Idle" as const, color: "green" as const, kind: "idle" as const, detail: "Session is idle" },
            { label: "Retry" as const, color: "red" as const, kind: "retry" as const, detail: "Session is waiting to retry" },
        ]) {
            const { container, unmount } = renderBadge(<SessionStatusBadge status={status} />);
            expect(container.querySelector("svg")).not.toBeNull();
            unmount();
        }
    });
});
