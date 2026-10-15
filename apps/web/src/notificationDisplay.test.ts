import { describe, expect, it } from "vitest";
import { ProjectResource } from "./api";
import { isInboxInteractionNotification, resolveNotificationDisplayText } from "./notificationDisplay";
import { InboxHistoryItem, PendingPermission, PendingQuestion } from "./store";
import { sessionProjectIndexKey } from "./pending";

const target = { deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_1", messageID: "msg_1" };

function projectResource(overrides: Partial<ProjectResource> = {}): ProjectResource {
    return {
        id: "prj_1",
        deviceId: "dev_1",
        ownerUserId: "user_1",
        directory: "/workspace/app",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

function pendingPermission(overrides: Partial<PendingPermission> = {}): PendingPermission {
    return {
        id: "perm_1",
        deviceId: "dev_1",
        projectPath: "/workspace/app",
        sessionID: "ses_1",
        messageID: "msg_1",
        title: "Bash",
        createdAt: 1,
        ...overrides,
    };
}

function pendingQuestion(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
    return {
        id: "q_1",
        deviceId: "dev_1",
        projectPath: "/workspace/app",
        sessionID: "ses_1",
        questions: [{ question: "Which branch?", header: "Choose a branch", options: [] }],
        tool: { messageID: "msg_1" },
        createdAt: 1,
        ...overrides,
    };
}

function historyPermission(permission: PendingPermission): InboxHistoryItem {
    return { id: `history:${permission.id}`, kind: "permission", item: permission, response: "once", respondedAt: 2 };
}

function historyQuestion(question: PendingQuestion): InboxHistoryItem {
    return { id: `history:${question.id}`, kind: "question", item: question, respondedAt: 2 };
}

const sessionTitles = { "dev_1:ses_1": "Build checkout flow" };

describe("resolveNotificationDisplayText", () => {
    it("assembles an idle title from the type constant, project resource, and latest session name", () => {
        const result = resolveNotificationDisplayText(
            { title: "app / Old name is idle", message: "", sourceKey: "task:watch_1", target },
            { sessionTitles, projectResources: [projectResource({ title: "App" })] },
        );
        expect(result).toEqual({ title: "App / Build checkout flow is idle", message: "" });
    });

    it("falls back to the project path basename for the idle project label", () => {
        const result = resolveNotificationDisplayText(
            { title: "Old / Old name is idle", message: "", sourceKey: "task:watch_1", target },
            { sessionTitles },
        );
        expect(result.title).toBe("app / Build checkout flow is idle");
    });

    it("assembles an idle title without a project part when the target has no project path", () => {
        const result = resolveNotificationDisplayText(
            { title: "Old name is idle", message: "", sourceKey: "task:watch_1", target: { deviceId: "dev_1", sessionID: "ses_1" } },
            { sessionTitles },
        );
        expect(result.title).toBe("Build checkout flow is idle");
    });

    it("prefers the sessionProjectIndex title over the session title index", () => {
        const result = resolveNotificationDisplayText(
            { title: "app / Old name is idle", message: "", sourceKey: "task:watch_1", target },
            {
                sessionProjectIndex: {
                    [sessionProjectIndexKey("dev_1", "ses_1")]: { projectPath: "/workspace/app", title: "Indexed name", deviceId: "dev_1" },
                },
                sessionTitles,
            },
        );
        expect(result.title).toBe("app / Indexed name is idle");
    });

    it("returns the frozen text when the session id cannot be resolved", () => {
        const item = { title: "app / Old name is idle", message: "", sourceKey: "task:watch_1", target };
        expect(resolveNotificationDisplayText(item, {})).toEqual({ title: item.title, message: item.message });
    });

    it("assembles a permission message from a pending permission matched by message id", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: Edit needs approval.", sourceKey: "opencode:key", target },
            { sessionTitles, pendingPermissions: [pendingPermission()] },
        );
        expect(result).toEqual({ title: "opencode needs approval", message: "app / Build checkout flow: Bash needs approval." });
    });

    it("assembles a permission message from Inbox history after the permission is resolved", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", sourceKey: "opencode:key", target },
            { sessionTitles, inboxHistory: [historyPermission(pendingPermission({ id: "perm_2" }))] },
        );
        expect(result.message).toBe("app / Build checkout flow: Bash needs approval.");
    });

    it("prefers a pending permission over a history entry", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", sourceKey: "opencode:key", target },
            {
                sessionTitles,
                pendingPermissions: [pendingPermission({ title: "Bash" })],
                inboxHistory: [historyPermission(pendingPermission({ id: "perm_2", title: "Edit" }))],
            },
        );
        expect(result.message).toBe("app / Build checkout flow: Bash needs approval.");
    });

    it("uses the producer fallback label when the pending permission has no title", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: x needs approval.", sourceKey: "opencode:key", target },
            { sessionTitles, pendingPermissions: [pendingPermission({ title: "" })] },
        );
        expect(result.message).toBe("app / Build checkout flow: Permission requested needs approval.");
    });

    it("assembles a question message from a pending question", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs input", message: "app / Old name: x needs your input.", sourceKey: "opencode:key", target },
            { sessionTitles, pendingQuestions: [pendingQuestion()] },
        );
        expect(result.message).toBe("app / Build checkout flow: Choose a branch needs your input.");
    });

    it("uses the question fallback label when the header is missing", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs input", message: "app / Old name: x needs your input.", sourceKey: "opencode:key", target },
            { sessionTitles, pendingQuestions: [pendingQuestion({ questions: [] })] },
        );
        expect(result.message).toBe("app / Build checkout flow: Question requested needs your input.");
    });

    it("assembles a Pi approval message from the constant body", () => {
        const result = resolveNotificationDisplayText(
            { title: "Pi needs approval", message: "app / Old name: Pi needs tool approval.", sourceKey: "pi:key", target: { ...target, messageID: undefined } },
            { sessionTitles },
        );
        expect(result.message).toBe("app / Build checkout flow: Pi needs tool approval.");
    });

    it("keeps the frozen text when multiple candidates cannot be disambiguated", () => {
        const item = {
            title: "opencode needs approval",
            message: "app / Old name: Bash needs approval.",
            sourceKey: "opencode:key",
            target: { ...target, messageID: undefined },
        };
        const result = resolveNotificationDisplayText(item, {
            sessionTitles,
            pendingPermissions: [pendingPermission({ id: "perm_1", title: "Bash" }), pendingPermission({ id: "perm_2", title: "Edit" })],
        });
        expect(result).toEqual({ title: item.title, message: item.message });
    });

    it("does not use interactions from another device", () => {
        const item = {
            title: "opencode needs approval",
            message: "app / Old name: Bash needs approval.",
            sourceKey: "opencode:key",
            target,
        };
        const result = resolveNotificationDisplayText(item, {
            sessionTitles,
            pendingPermissions: [pendingPermission({ deviceId: "dev_2" })],
        });
        expect(result).toEqual({ title: item.title, message: item.message });
    });

    it("keeps notifications without a recognized source key unchanged", () => {
        const item = { title: "Device deleted", message: "dev was permanently deleted.", target };
        expect(resolveNotificationDisplayText(item, { sessionTitles })).toEqual({ title: item.title, message: item.message });
    });

    it("keeps local notifications without a target unchanged", () => {
        const item = { title: "Session deleted", message: "Old name was permanently deleted." };
        expect(resolveNotificationDisplayText(item, { sessionTitles })).toEqual({ title: item.title, message: item.message });
    });

    it("does not leak titles across devices", () => {
        const item = { title: "app / Old name is idle", message: "", sourceKey: "task:watch_1", target };
        const result = resolveNotificationDisplayText(item, {
            sessionProjectIndex: {
                [sessionProjectIndexKey("dev_2", "ses_1")]: { projectPath: "/workspace/app", title: "Other device", deviceId: "dev_2" },
            },
        });
        expect(result).toEqual({ title: item.title, message: item.message });
    });

    it("accepts an empty context", () => {
        const item = { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", sourceKey: "opencode:key", target };
        expect(resolveNotificationDisplayText(item, {})).toEqual({ title: item.title, message: item.message });
    });

    it("matches the notification target project path when disambiguating", () => {
        const result = resolveNotificationDisplayText(
            { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", sourceKey: "opencode:key", target: { ...target, messageID: "missing" } },
            {
                sessionTitles,
                pendingPermissions: [
                    pendingPermission({ id: "perm_1", title: "Bash", projectPath: "/workspace/app" }),
                    pendingPermission({ id: "perm_2", title: "Edit", projectPath: "/workspace/other", messageID: "other" }),
                ],
            },
        );
        expect(result.message).toBe("app / Build checkout flow: Bash needs approval.");
    });

    it("uses the fresh context each call instead of a cached label", () => {
        const item = { title: "opencode needs approval", message: "app / Old name: Bash needs approval.", sourceKey: "opencode:key", target };
        const first = resolveNotificationDisplayText(item, { sessionTitles, pendingPermissions: [pendingPermission({ title: "Bash" })] });
        const second = resolveNotificationDisplayText(item, { sessionTitles, pendingPermissions: [pendingPermission({ title: "Edit" })] });
        expect(first.message).toBe("app / Build checkout flow: Bash needs approval.");
        expect(second.message).toBe("app / Build checkout flow: Edit needs approval.");
    });
});

describe("isInboxInteractionNotification", () => {
    it("classifies opencode permission, opencode question, and Pi approval notifications as Inbox interactions", () => {
        expect(isInboxInteractionNotification({ title: "opencode needs approval", sourceKey: "opencode:dev_1:app:ses_1:permission:perm_1" })).toBe(true);
        expect(isInboxInteractionNotification({ title: "opencode needs input", sourceKey: "opencode:dev_1:app:ses_1:question:q_1" })).toBe(true);
        expect(isInboxInteractionNotification({ title: "Pi needs approval", sourceKey: "pi:dev_1:app:ses_1:pi-approval:appr_1" })).toBe(true);
        expect(isInboxInteractionNotification({ title: "Build finished", sourceKey: "task:dev_1:ses_1" })).toBe(false);
        expect(isInboxInteractionNotification({ title: "Plain", sourceKey: undefined })).toBe(false);
    });

    it("still classifies an opencode permission when the source key is normalized", () => {
        expect(isInboxInteractionNotification({ title: "opencode needs approval", sourceKey: "opencode:dev_1:_2Fworkspace_2Fapp:ses_1:permission:perm_1-abc123" })).toBe(true);
    });
});
