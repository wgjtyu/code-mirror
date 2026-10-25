import { useEffect, useRef } from "react";
import { piProjectWorkspaceKey } from "./api";
import { subscribePiSessionActivity } from "./piSessionActivity";

const ACTIVITY_REFRESH_DELAY = 1_000;
const FALLBACK_REFRESH_DELAY = 30_000;
const RETRY_DELAY = 5_000;
const REQUEST_TIMEOUT = 20_000;

type RevalidateSessions = (
    directory: string,
    options?: {
        deviceId?: string;
        preserveSessionId?: string;
        signal?: AbortSignal;
        throwOnError?: boolean;
        onBusy?: () => void;
    },
) => Promise<void>;

type PiProjectSessionActivityOptions = {
    userId: string;
    deviceId: string;
    projectId: string;
    directory: string;
    deviceOnline: boolean;
    selectedSessionId: string;
    revalidateSessions: RevalidateSessions;
};

export function usePiProjectSessionActivity(options: PiProjectSessionActivityOptions): void {
    const latest = useRef(options);
    latest.current = options;

    useEffect(() => {
        const { userId, deviceId, projectId, directory, deviceOnline } = options;
        if (!userId || !deviceId || !projectId || !deviceOnline || directory !== piProjectWorkspaceKey(projectId)) return;

        let disposed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timerAt = Infinity;
        let controller: AbortController | undefined;
        let inFlight = false;
        let version = 0;

        const active = () => !disposed
            && document.visibilityState !== "hidden"
            && navigator.onLine !== false;
        const schedule = (delay: number) => {
            if (!active()) return;
            const at = Date.now() + delay;
            if (timer !== undefined && timerAt <= at) return;
            if (timer !== undefined) clearTimeout(timer);
            timerAt = at;
            timer = setTimeout(() => {
                timer = undefined;
                timerAt = Infinity;
                void refresh();
            }, delay);
        };
        const invalidate = (delay: number) => {
            version++;
            schedule(delay);
        };
        const refresh = async () => {
            if (!active()) return;
            if (inFlight) {
                schedule(ACTIVITY_REFRESH_DELAY);
                return;
            }
            inFlight = true;
            const startedVersion = version;
            const requestController = new AbortController();
            controller = requestController;
            const timeout = setTimeout(() => requestController.abort(), REQUEST_TIMEOUT);
            let failed = false;
            let busy = false;
            try {
                await latest.current.revalidateSessions(directory, {
                    deviceId,
                    preserveSessionId: latest.current.selectedSessionId,
                    signal: requestController.signal,
                    throwOnError: true,
                    onBusy: () => { busy = true; },
                });
            } catch {
                failed = true;
            } finally {
                clearTimeout(timeout);
                if (controller === requestController) controller = undefined;
                inFlight = false;
                if (disposed) return;
                if (version !== startedVersion) schedule(0);
                else schedule(failed || busy ? RETRY_DELAY : FALLBACK_REFRESH_DELAY);
            }
        };
        const unsubscribe = subscribePiSessionActivity((event) => {
            if (event.userId !== userId || (event.deviceId && event.deviceId !== deviceId)) return;
            if (event.reset) {
                invalidate(ACTIVITY_REFRESH_DELAY);
                return;
            }
            if (event.deviceId !== deviceId || event.projectId !== projectId) return;
            // Busy hints update running status, and the pushed status index
            // updates the card metadata in place (ADR-0137). Only the turn end
            // needs an authoritative catalog pass, which also restores order and
            // discovers sessions created by another client.
            if (event.status === "busy") return;
            invalidate(0);
        });
        const onAvailabilityChange = () => {
            if (!active()) {
                if (timer !== undefined) clearTimeout(timer);
                timer = undefined;
                timerAt = Infinity;
                controller?.abort();
                return;
            }
            invalidate(0);
        };

        document.addEventListener("visibilitychange", onAvailabilityChange);
        window.addEventListener("online", onAvailabilityChange);
        window.addEventListener("offline", onAvailabilityChange);
        schedule(FALLBACK_REFRESH_DELAY);
        return () => {
            disposed = true;
            unsubscribe();
            if (timer !== undefined) clearTimeout(timer);
            controller?.abort();
            document.removeEventListener("visibilitychange", onAvailabilityChange);
            window.removeEventListener("online", onAvailabilityChange);
            window.removeEventListener("offline", onAvailabilityChange);
        };
    }, [options.deviceId, options.deviceOnline, options.directory, options.projectId, options.userId]);
}
