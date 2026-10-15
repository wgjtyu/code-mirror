import { describe, expect, it } from "vitest";
import { resolveNotificationDisplayText } from "./notificationDisplay";
import { sessionProjectIndexKey } from "./pending";

const baseTarget = { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1" };

describe("resolveNotificationDisplayText", () => {
    it("replaces the frozen session name in an idle title with the latest indexed title", () => {
        const result = resolveNotificationDisplayText(
            { title: "app / Session ses_abcd...mnop is idle", message: "", target: baseTarget },
            {
                sessionProjectIndex: {
                    [sessionProjectIndexKey("dev_1", "ses_1")]: { projectPath: "/workspace/app", title: "Build checkout flow", deviceId: "dev_1" },
                },
            },
        );
        expect(result.title).toBe("app / Build checkout flow is idle");
        expect(result.message).toBe("");
    });

    it("replaces the session name in an idle title without a project prefix", () => {
        const result = resolveNotificationDisplayText(
            { title: "Old name is idle", message: "", target: baseTarget },
            { sessionTitles: { "dev_1:ses_1": "New name" } },
        );
        expect(result.title).toBe("New name is idle");
    });

    it("falls back to the unscoped session title index when no device-scoped entry exists", () => {
        const result = resolveNotificationDisplayText(
            { title: "app / Old name is idle", message: "", target: baseTarget },
            { sessionTitles: { ses_1: "New name" } },
        );
        expect(result.title).toBe("app / New name is idle");
    });

    it("replaces the session name in an interaction message and keeps the body", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", target: baseTarget },
            { sessionTitles: { "dev_1:ses_1": "New name" } },
        );
        expect(result.title).toBe("opencode needs approval");
        expect(result.message).toBe("app / New name: Bash needs approval.");
    });

    it("replaces the session name in an interaction message without a project prefix", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs input", message: "Old name: Choose an option needs your input.", target: baseTarget },
            { sessionTitles: { "dev_1:ses_1": "New name" } },
        );
        expect(result.message).toBe("New name: Choose an option needs your input.");
    });

    it("keeps a body that itself contains a colon-space intact", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: bash: npm test needs approval.", target: baseTarget },
            { sessionTitles: { "dev_1:ses_1": "New name" } },
        );
        expect(result.message).toBe("app / New name: bash: npm test needs approval.");
    });

    it("returns the frozen text when the session cannot be resolved", () => {
        const item = { title: "app / Old name is idle", message: "", target: baseTarget };
        expect(resolveNotificationDisplayText(item, {})).toEqual({ title: item.title, message: item.message });
    });

    it("returns the frozen text when the notification has no session target", () => {
        const item = { title: "Device deleted", message: "dev was permanently deleted." };
        expect(
            resolveNotificationDisplayText(item, { sessionTitles: { ses_1: "New name" } }),
        ).toEqual({ title: item.title, message: item.message });
    });

    it("returns the frozen text when the latest name matches the frozen name", () => {
        const item = { title: "app / Build checkout flow is idle", message: "", target: baseTarget };
        expect(
            resolveNotificationDisplayText(item, { sessionTitles: { "dev_1:ses_1": "Build checkout flow" } }).title,
        ).toBe(item.title);
    });

    it("leaves titles without the idle suffix untouched", () => {
        const item = { title: "opencode needs approval", message: "", target: baseTarget };
        expect(
            resolveNotificationDisplayText(item, { sessionTitles: { "dev_1:ses_1": "New name" } }),
        ).toEqual({ title: item.title, message: item.message });
    });

    it("leaves messages without a subject separator untouched", () => {
        const item = { title: "", message: "no separator here", target: baseTarget };
        expect(
            resolveNotificationDisplayText(item, { sessionTitles: { "dev_1:ses_1": "New name" } }).message,
        ).toBe(item.message);
    });

    it("prefers the sessionProjectIndex title over the session title index", () => {
        const result = resolveNotificationDisplayText(
            { title: "app / Old name is idle", message: "", target: baseTarget },
            {
                sessionProjectIndex: {
                    [sessionProjectIndexKey("dev_1", "ses_1")]: { projectPath: "/workspace/app", title: "Indexed name", deviceId: "dev_1" },
                },
                sessionTitles: { "dev_1:ses_1": "Fallback name" },
            },
        );
        expect(result.title).toBe("app / Indexed name is idle");
    });

    it("does not leak titles across devices", () => {
        const item = { title: "app / Old name is idle", message: "", target: baseTarget };
        const result = resolveNotificationDisplayText(item, {
            sessionProjectIndex: {
                [sessionProjectIndexKey("dev_2", "ses_1")]: { projectPath: "/workspace/app", title: "Other device", deviceId: "dev_2" },
            },
        });
        expect(result.title).toBe(item.title);
    });
});
