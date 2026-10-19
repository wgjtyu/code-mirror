import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteProjectResource } from "./api";
import { useProjectDeletion } from "./useProjectDeletion";

vi.mock("./api", async () => ({
    ...(await vi.importActual<typeof import("./api")>("./api")),
    deleteProjectResource: vi.fn(),
}));
const mockedDeleteProjectResource = vi.mocked(deleteProjectResource);

beforeEach(() => {
    mockedDeleteProjectResource.mockReset();
});

const target = {
    id: "proj_1",
    name: "app",
    directory: "/workspace/app",
    deviceId: "dev_1",
    accessRole: "owner" as const,
};

describe("useProjectDeletion", () => {
    it("refuses to open for operators and missing access roles", () => {
        const { result } = renderHook(() =>
            useProjectDeletion({
                addNotificationHistory: vi.fn(),
                onDeleted: vi.fn(),
            }),
        );
        act(() => result.current.open({ ...target, accessRole: "operator" }));
        expect(result.current.target).toBeNull();
        act(() => result.current.open({ ...target, accessRole: undefined }));
        expect(result.current.target).toBeNull();
    });

    it("deletes the project and forwards the cascade result", async () => {
        mockedDeleteProjectResource.mockResolvedValue({
            ok: true,
            projectId: "proj_1",
            deletedSessionIds: ["ses_1", "ses_2"],
        });
        const addNotificationHistory = vi.fn();
        const onDeleted = vi.fn(async () => undefined);
        const { result } = renderHook(() =>
            useProjectDeletion({
                currentUserId: "usr_1",
                currentDeviceId: "dev_1",
                addNotificationHistory,
                onDeleted,
            }),
        );
        act(() => result.current.open(target));
        await act(async () => await result.current.remove());
        expect(mockedDeleteProjectResource).toHaveBeenCalledWith("proj_1");
        expect(onDeleted).toHaveBeenCalledWith({
            deviceId: "dev_1",
            projectId: "proj_1",
            directory: "/workspace/app",
            sessionIds: ["ses_1", "ses_2"],
            requestToken: 1,
        });
        expect(addNotificationHistory).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Project deleted", color: "red" }),
        );
        expect(result.current.target).toBeNull();
        expect(result.current.busy).toBe(false);
    });

    it("allows deleting the next project before local cleanup finishes", async () => {
        mockedDeleteProjectResource.mockResolvedValue({
            ok: true,
            projectId: "proj_1",
            deletedSessionIds: ["ses_1"],
        });
        let finishCleanup!: () => void;
        const onDeleted = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    finishCleanup = resolve;
                }),
        );
        const { result } = renderHook(() =>
            useProjectDeletion({
                currentUserId: "usr_1",
                currentDeviceId: "dev_1",
                addNotificationHistory: vi.fn(),
                onDeleted,
            }),
        );
        act(() => result.current.open(target));
        let firstRemove!: Promise<void>;
        act(() => {
            firstRemove = result.current.remove();
        });
        await waitFor(() => expect(result.current.busy).toBe(false));
        expect(result.current.target).toBeNull();
        expect(onDeleted).toHaveBeenCalledTimes(1);

        act(() =>
            result.current.open({
                ...target,
                id: "proj_2",
                name: "next",
                directory: "/workspace/next",
            }),
        );
        expect(result.current.target?.id).toBe("proj_2");

        finishCleanup();
        await act(async () => await firstRemove);
    });

    it("reports commit success even when local cleanup fails", async () => {
        mockedDeleteProjectResource.mockResolvedValue({
            ok: true,
            projectId: "proj_1",
            deletedSessionIds: ["ses_1"],
        });
        const addNotificationHistory = vi.fn();
        const onDeleted = vi.fn(async () => {
            throw new Error("IndexedDB unavailable");
        });
        const { result } = renderHook(() =>
            useProjectDeletion({
                currentUserId: "usr_1",
                currentDeviceId: "dev_1",
                addNotificationHistory,
                onDeleted,
            }),
        );
        act(() => result.current.open(target));
        await act(async () => await result.current.remove());
        expect(onDeleted).toHaveBeenCalledTimes(1);
        expect(result.current.error).toBe("");
        expect(result.current.target).toBeNull();
        expect(addNotificationHistory).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Project deleted" }),
        );
        expect(addNotificationHistory).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Project deleted, local cleanup incomplete",
                color: "yellow",
            }),
        );
    });

    it("keeps the modal retryable when the server rejects the deletion", async () => {
        mockedDeleteProjectResource.mockRejectedValue(
            new Error("a session in this project is busy or in retry state"),
        );
        const onDeleted = vi.fn(async () => undefined);
        const { result } = renderHook(() =>
            useProjectDeletion({
                addNotificationHistory: vi.fn(),
                onDeleted,
            }),
        );
        act(() => result.current.open(target));
        await act(async () => await result.current.remove());
        expect(onDeleted).not.toHaveBeenCalled();
        expect(result.current.target?.id).toBe("proj_1");
        expect(result.current.error).toContain("busy");
        expect(result.current.busy).toBe(false);
    });
});
