import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { opencode } from "./api";
import { usePermissionResponses } from "./usePermissionResponses";

vi.mock("./api", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./api")>();
    return { ...actual, opencode: vi.fn() };
});

describe("usePermissionResponses", () => {
    beforeEach(() => vi.mocked(opencode).mockReset().mockResolvedValue(true));

    it("responds with the interaction device, project and session", async () => {
        const removePendingPermission = vi.fn();
        const setError = vi.fn();
        const permission = {
            id: "perm_remote",
            deviceId: "dev_remote",
            projectPath: "/workspace/remote",
            sessionID: "ses_remote",
            title: "Approve",
            createdAt: 1,
        };
        const { result } = renderHook(() => usePermissionResponses({
            notifiedPermissionIdsRef: { current: new Set() },
            recordInboxPermissionResponse: vi.fn(),
            removePendingPermission,
            setError,
        }));

        await act(() => result.current.respondToPermission(permission, "once"));

        expect(opencode).toHaveBeenCalledWith("dev_remote", {
            method: "POST",
            path: "/session/ses_remote/permissions/perm_remote",
            projectPath: "/workspace/remote",
            body: { response: "once" },
        });
        expect(removePendingPermission).toHaveBeenCalledWith("perm_remote", "dev_remote", "/workspace/remote", "ses_remote");
    });

    it("fails closed instead of falling back to the current page directory", async () => {
        const setError = vi.fn();
        const { result } = renderHook(() => usePermissionResponses({
            notifiedPermissionIdsRef: { current: new Set() },
            recordInboxPermissionResponse: vi.fn(),
            removePendingPermission: vi.fn(),
            setError,
        }));

        await act(() => result.current.respondToPermission({
            id: "perm_pathless",
            deviceId: "dev_remote",
            projectPath: "",
            sessionID: "ses_remote",
            title: "Approve",
            createdAt: 1,
        }, "once"));

        expect(opencode).not.toHaveBeenCalled();
        expect(setError).toHaveBeenCalledWith("This interaction is missing its response target.");
    });
});
