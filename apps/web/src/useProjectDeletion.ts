import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ResourceAccessRole, deleteProjectResource } from "./api";
import { canDeleteProject } from "./accessRoles";
import { errorMessage } from "./appHelpers";

export type ProjectDeletionTarget = {
    id: string;
    name: string;
    directory: string;
    deviceId?: string;
    accessRole?: ResourceAccessRole;
};

type Options = {
    currentUserId?: string;
    currentDeviceId?: string;
    addNotificationHistory: (item: {
        title: string;
        message: string;
        color?: string;
    }) => void;
    onDeleted: (params: {
        deviceId: string;
        projectId: string;
        directory: string;
        sessionIds: string[];
        requestToken: number;
    }) => Promise<void>;
};

export function useProjectDeletion({
    currentUserId,
    currentDeviceId,
    addNotificationHistory,
    onDeleted,
}: Options) {
    const [target, setTarget] = useState<ProjectDeletionTarget | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const captureRef = useRef<{
        userId?: string;
        deviceId?: string;
        projectId: string;
        requestToken: number;
    } | null>(null);
    const currentUserIdRef = useRef(currentUserId);
    const currentDeviceIdRef = useRef(currentDeviceId);
    currentUserIdRef.current = currentUserId;
    currentDeviceIdRef.current = currentDeviceId;
    const tokenCounterRef = useRef(0);

    const open = useCallback(
        (next: ProjectDeletionTarget) => {
            const deviceId = next?.deviceId || currentDeviceIdRef.current;
            if (!next?.id || !deviceId || busy) return;
            if (!canDeleteProject(next.accessRole)) return;
            setError("");
            setTarget({ ...next, deviceId });
        },
        [busy],
    );

    const close = useCallback(() => {
        if (busy) return;
        setTarget(null);
        setError("");
    }, [busy]);

    const remove = useCallback(async () => {
        const current = target;
        const deviceId = current?.deviceId || currentDeviceIdRef.current;
        if (!current?.id || !deviceId || busy) return;
        if (!canDeleteProject(current.accessRole)) {
            setError("You need owner access to delete this project.");
            return;
        }
        tokenCounterRef.current += 1;
        const requestToken = tokenCounterRef.current;
        captureRef.current = {
            userId: currentUserIdRef.current,
            deviceId,
            projectId: current.id,
            requestToken,
        };
        setBusy(true);
        setError("");
        const isCurrentRequest = () => {
            const capture = captureRef.current;
            const currentDevice = currentDeviceIdRef.current;
            return (
                capture?.projectId === current.id &&
                capture.requestToken === requestToken &&
                capture.userId === currentUserIdRef.current &&
                (currentDevice === undefined || capture.deviceId === currentDevice)
            );
        };
        try {
            const result = await deleteProjectResource(current.id);
            if (!isCurrentRequest()) return;
            const sessionIds = Array.isArray(result.deletedSessionIds)
                ? result.deletedSessionIds.filter(Boolean)
                : [];
            addNotificationHistory({
                title: "Project deleted",
                message:
                    sessionIds.length > 0
                        ? `${current.name} and ${sessionIds.length} session${sessionIds.length === 1 ? "" : "s"} were permanently deleted.`
                        : `${current.name} was permanently deleted.`,
                color: "red",
            });
            await onDeleted({
                deviceId,
                projectId: result.projectId || current.id,
                directory: current.directory,
                sessionIds,
                requestToken,
            });
            if (!isCurrentRequest()) return;
            setTarget(null);
        } catch (err) {
            if (!isCurrentRequest()) return;
            setError(errorMessage(err));
        } finally {
            if (captureRef.current?.requestToken === requestToken) {
                captureRef.current = null;
                setBusy(false);
            }
        }
    }, [addNotificationHistory, busy, onDeleted, target]);

    // 账号或设备切换后丢弃旧请求的完成回调，避免把上一个作用域的结果写进新状态。
    useEffect(() => {
        const capture = captureRef.current;
        if (!capture) return;
        if (
            capture.userId !== currentUserId ||
            capture.deviceId !== currentDeviceId
        ) {
            captureRef.current = null;
            setTarget(null);
            setError("");
            setBusy(false);
        }
    }, [currentUserId, currentDeviceId]);

    return useMemo(
        () => ({ busy, close, error, open, remove, target }),
        [busy, close, error, open, remove, target],
    );
}

export type ProjectDeletionState = ReturnType<typeof useProjectDeletion>;
