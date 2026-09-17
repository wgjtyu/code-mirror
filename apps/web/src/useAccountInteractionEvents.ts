import { useEffect, useRef } from "react";
import { interactionEventsURL, isPiProjectWorkspaceKey, listPiApprovals, piProjectIdFromWorkspaceKey } from "./api";
import { interactionCompositeKeyForItem, parseInteractionCompositeKey } from "./interactionIdentity";
import { logPiApprovalDiagnostic } from "./piApprovalDiagnostics";
import { parseOpencodeEvent } from "./opencodeEventParser";
import { parsePiApprovalEvent, pendingPiApproval } from "./piApproval";
import { getSessionProjectInfo, sessionProjectIndexKey } from "./pending";
import { type PendingPiApproval, useWebStore } from "./store";
import type { OpencodeEvent, SessionStatusType } from "./useOpencodeEvents";
import { prunePiChatScopes } from "./piChatCache";
import { publishPiSessionActivity } from "./piSessionActivity";
import { isPiPromptSubmissionInFlight } from "./piPromptTracking";
import { addAccountInteractionCoverage, clearAccountInteractionCoverage, removeAccountInteractionCoverage } from "./accountInteractionCoverage";

type AccountInteractionBackend = "opencode" | "pi";

type InteractionSource = {
    backend: AccountInteractionBackend;
    deviceId: string;
    projectId: string;
    projectPath: string;
    sessionId: string;
    fullDevice: boolean;
};

type UseAccountInteractionEventsOptions = {
    auth: string;
    applyOpencodeInteractionEvent: (event: OpencodeEvent, updateSelectedStatus?: boolean, discover?: boolean) => boolean;
    notifyPiApprovalRequested: (approval: PendingPiApproval) => void;
    onApprovalDiscovered?: (approval: PendingPiApproval) => void;
};

const eventTypes = [
    "connected",
    "scope_replaced",
    "opencode_interaction",
    "opencode_interaction_snapshot",
    "pi_approval_index",
    "pi_approval",
    "pi_session_status",
    "pi_session_activity",
    "source_refresh",
    "source_ready",
    "source_offline",
    "source_resync",
] as const;

export function useAccountInteractionEvents({
    auth,
    applyOpencodeInteractionEvent,
    notifyPiApprovalRequested,
    onApprovalDiscovered,
}: UseAccountInteractionEventsOptions): void {
    const currentUserId = useWebStore((state) => state.currentUserId);
    const applyRef = useRef(applyOpencodeInteractionEvent);
    const notifyRef = useRef(notifyPiApprovalRequested);
    const discoveredRef = useRef(onApprovalDiscovered);
    applyRef.current = applyOpencodeInteractionEvent;
    notifyRef.current = notifyPiApprovalRequested;
    discoveredRef.current = onApprovalDiscovered;

    useEffect(() => {
        if (auth !== "authenticated" || !currentUserId) return;
        const trustedUserId = currentUserId;
        const source = new EventSource(interactionEventsURL(), { withCredentials: true });
        const refs = new Map<string, InteractionSource>();
        const refreshes = new Map<string, Promise<boolean>>();
        const refreshControllers = new Map<string, AbortController>();
        const refVersions = new Map<string, number>();
        const piIndexVersions = new Map<string, number>();
        const piStatusVersions = new Map<string, { epoch: string; sequence: number }>();
        const piContentVersions = new Map<string, { epoch: string; sequence: number }>();
        const piReadyDevices = new Set<string>();
        const piBaselineDevices = new Set<string>();
        const retryAttempts = new Map<string, number>();
        const retryTimers = new Map<string, number>();
        let scopes: InteractionSource[] = [];
        let scopeRevision = 0;
        let cancelled = false;
        let opencodeTail = Promise.resolve();
        const isCurrent = () => !cancelled && useWebStore.getState().currentUserId === trustedUserId;
        const invalidatePiRefreshes = (targetDeviceId?: string, preserveBaseline = false) => {
            for (const [key, controller] of refreshControllers) {
                if (targetDeviceId && refs.get(key)?.deviceId !== targetDeviceId) continue;
                controller.abort();
                refreshControllers.delete(key);
                refreshes.delete(key);
            }
            const deviceIds = new Set([...refs.values()].filter((ref) => !targetDeviceId || ref.deviceId === targetDeviceId).map((ref) => ref.deviceId));
            for (const deviceId of deviceIds) piIndexVersions.set(deviceId, (piIndexVersions.get(deviceId) || 0) + 1);
            if (targetDeviceId) piReadyDevices.delete(targetDeviceId);
            else piReadyDevices.clear();
            if (!preserveBaseline) {
                if (targetDeviceId) piBaselineDevices.delete(targetDeviceId);
                else piBaselineDevices.clear();
            }
            for (const [deviceId, timer] of retryTimers) {
                if (targetDeviceId && deviceId !== targetDeviceId) continue;
                window.clearTimeout(timer);
                retryTimers.delete(deviceId);
                retryAttempts.delete(deviceId);
            }
        };

        const refreshSession = (target: InteractionSource, discover: boolean) => {
            const key = sourceKey(target);
            const existing = refreshes.get(key);
            if (existing) return existing;
            const version = refVersions.get(key) || 0;
            const controller = new AbortController();
            refreshControllers.set(key, controller);
            let refresh!: Promise<boolean>;
            refresh = (async () => {
                try {
                    const expectedCursor = useWebStore.getState().piApprovalCursors[piApprovalCursorKey(target.deviceId, target.sessionId)] || null;
                    const snapshot = await listPiApprovals(target.deviceId, target.sessionId, { signal: controller.signal });
                    if (!isCurrent() || controller.signal.aborted || refVersions.get(key) !== version || !refs.has(key)) return false;
                    const store = useWebStore.getState();
                    const projectPath = target.projectPath
                        || getSessionProjectInfo(store.sessionProjectIndex, target.sessionId, target.deviceId)?.projectPath
                        || "";
                    const known = new Set(store.pendingPiApprovals.map((approval) => interactionCompositeKeyForItem("pi-approval", approval)));
                    const approvals = snapshot.approvals.map((approval) => ({
                        ...pendingPiApproval(approval, target.deviceId, projectPath),
                        projectID: target.projectId || undefined,
                    }));
                    if (approvals.length > 0) {
                        logPiApprovalDiagnostic("snapshot_loaded", {
                            approvalCount: approvals.length,
                            approvalIds: approvals.slice(0, 20).map((approval) => approval.id),
                            deviceId: target.deviceId,
                            discover,
                            sessionId: target.sessionId,
                        });
                    }
                    if (!store.replacePendingPiApprovals(target.deviceId, target.sessionId, approvals, snapshot.cursor, expectedCursor)) {
                        if (approvals.length > 0) {
                            logPiApprovalDiagnostic("snapshot_replace_skipped", {
                                approvalIds: approvals.slice(0, 20).map((approval) => approval.id),
                                deviceId: target.deviceId,
                                discover,
                                sessionId: target.sessionId,
                            }, "warn");
                        }
                        return true;
                    }
                    for (const approval of approvals) {
                        const identity = interactionCompositeKeyForItem("pi-approval", approval);
                        if (known.has(identity)) {
                            logPiApprovalDiagnostic("approval_known", {
                                approvalId: approval.id,
                                deviceId: approval.deviceId,
                                discover,
                                sessionId: approval.sessionId,
                            });
                            continue;
                        }
                        // A baseline snapshot must not replay desktop notifications,
                        // but every still-actionable approval must enter the in-app
                        // presentation queue. Otherwise the first approval observed
                        // after a page load or account-event reconnect remains only in
                        // the Inbox store and its decision modal never opens.
                        const notified = discover;
                        if (notified) notifyRef.current(approval);
                        const discoveryCallbackRegistered = Boolean(discoveredRef.current);
                        logPiApprovalDiagnostic("approval_discovered", {
                            approvalId: approval.id,
                            deviceId: approval.deviceId,
                            discover,
                            discoveryCallbackRegistered,
                            notified,
                            sessionId: approval.sessionId,
                        });
                        discoveredRef.current?.(approval);
                    }
                    return true;
                } catch {
                    logPiApprovalDiagnostic("snapshot_failed", {
                        deviceId: target.deviceId,
                        discover,
                        sessionId: target.sessionId,
                    }, "warn");
                    return false;
                } finally {
                    if (refreshes.get(key) === refresh) refreshes.delete(key);
                    if (refreshControllers.get(key) === controller) refreshControllers.delete(key);
                }
            })();
            refreshes.set(key, refresh);
            return refresh;
        };

        const scheduleRetry = (deviceId: string, indexVersion: number) => {
            if (retryTimers.has(deviceId)) return;
            const attempt = retryAttempts.get(deviceId) || 0;
            const delay = Math.min(30_000, 2_000 * (2 ** attempt));
            retryAttempts.set(deviceId, attempt + 1);
            retryTimers.set(deviceId, window.setTimeout(() => {
                retryTimers.delete(deviceId);
                if (isCurrent() && piIndexVersions.get(deviceId) === indexVersion && !piReadyDevices.has(deviceId)) retryRefs({ deviceId });
            }, delay));
        };

        const retryRefs = (filter?: Pick<InteractionSource, "deviceId">) => {
            const sessionsByDevice = new Map<string, Map<string, InteractionSource>>();
            for (const ref of refs.values()) {
                if (filter && ref.deviceId !== filter.deviceId) continue;
                const sessions = sessionsByDevice.get(ref.deviceId) || new Map<string, InteractionSource>();
                sessions.set(sourceKey(ref), ref);
                sessionsByDevice.set(ref.deviceId, sessions);
            }
            for (const [deviceId, sessions] of sessionsByDevice) {
                const discover = piBaselineDevices.has(deviceId);
                const indexVersion = piIndexVersions.get(deviceId) || 0;
                void Promise.all([...sessions.values()].map((target) => refreshSession(target, discover))).then((results) => {
                    if (!isCurrent() || piIndexVersions.get(deviceId) !== indexVersion) return;
                    if (results.some((ready) => !ready)) {
                        removeAccountInteractionCoverage("pi", deviceId);
                        piReadyDevices.delete(deviceId);
                        scheduleRetry(deviceId, indexVersion);
                        return;
                    }
                    retryAttempts.delete(deviceId);
                    piBaselineDevices.add(deviceId);
                    piReadyDevices.add(deviceId);
                    addAccountInteractionCoverage("pi", deviceId);
                });
            }
        };

        const listeners: Array<[string, EventListener]> = [];
        const listen = (type: typeof eventTypes[number], listener: (frame: Record<string, unknown>) => void) => {
            const wrapped: EventListener = (event) => {
                if (!isCurrent() || !(event instanceof MessageEvent)) return;
                const frame = parseFrame(event.data);
                if (frame) listener(frame);
            };
            source.addEventListener(type, wrapped);
            listeners.push([type, wrapped]);
        };

        listen("scope_replaced", (frame) => {
            const nextScopes = parseScopes(frame);
            if (!nextScopes) return;
            invalidatePiRefreshes();
            piStatusVersions.clear();
            piContentVersions.clear();
            clearPiAccountRuntimeStatuses();
            scopes = nextScopes;
            scopeRevision++;
            clearAccountInteractionCoverage();
            replaceScope(scopes);
            prunePiRuntimeStatuses(scopes);
            const store = useWebStore.getState();
            prunePiChatScopes(trustedUserId, (deviceId, sessionId) => {
                const info = getSessionProjectInfo(store.sessionProjectIndex, sessionId, deviceId);
                const target = interactionSourceForPending("pi", deviceId, info?.projectID, info?.projectPath || "", sessionId);
                return scopes.some((scope) => scopeContains(scope, target));
            });
            publishPiSessionActivity({ userId: trustedUserId, deviceId: "", reset: true });
            for (const [key, ref] of refs) {
                if (scopes.some((scope) => scopeContains(scope, ref))) continue;
                refreshControllers.get(key)?.abort();
                refVersions.set(key, (refVersions.get(key) || 0) + 1);
                refs.delete(key);
            }
        });
        listen("opencode_interaction", (frame) => {
            const trustedDeviceId = frameString(frame, "deviceId");
            if (!trustedDeviceId) return;
            opencodeTail = opencodeTail.then(async () => {
                const event = await parseOpencodeEvent(JSON.stringify(frame));
                if (!event || !isCurrent()) return;
                event.deviceId = trustedDeviceId;
                event.projectPath = frameString(frame, "projectPath") || event.projectPath;
                event.sessionID ||= frameString(frame, "sessionId", "sessionID");
                if (!scopes.some((scope) => scopeContains(scope, interactionSourceForOpencodeEvent(event)))) return;
                rememberEventSource(event);
                applyRef.current(event);
            }).catch(() => undefined);
        });
        listen("opencode_interaction_snapshot", (frame) => {
            const revision = scopeRevision;
            opencodeTail = opencodeTail.then(async () => {
                const deviceId = frameString(frame, "deviceId");
                const projectId = frameString(frame, "projectId", "projectID");
                const projectPath = frameString(frame, "projectPath");
                const values = Array.isArray(frame.interactions) ? frame.interactions : null;
                if (!deviceId || !projectPath || !values) return;
                if (revision !== scopeRevision || !scopes.some((scope) => scope.backend === "opencode" && scope.deviceId === deviceId)) return;
                const keys = new Set<string>();
                for (const value of values) {
                    if (!isRecord(value)) continue;
                    const event = await parseOpencodeEvent(JSON.stringify({ ...value, deviceId, projectId, projectPath }));
                    if (!event || !isCurrent() || revision !== scopeRevision) return;
                    event.deviceId = deviceId;
                    event.projectID ||= projectId;
                    event.projectPath ||= projectPath;
                    const target = interactionSourceForOpencodeEvent(event);
                    if (!scopes.some((scope) => scopeContains(scope, target))) continue;
                    if (event.permission) keys.add(interactionCompositeKeyForItem("permission", { ...event.permission, deviceId, projectPath }));
                    if (event.question) keys.add(interactionCompositeKeyForItem("question", { ...event.question, deviceId, projectPath }));
                    rememberEventSource(event);
                    applyRef.current(event, false, false);
                }
                if (!isCurrent() || revision !== scopeRevision) return;
                useWebStore.setState((store) => ({
                    pendingPermissions: store.pendingPermissions.filter((item) => item.deviceId !== deviceId || item.projectPath !== projectPath || !scopes.some((scope) => scopeContains(scope, interactionSourceForPending("opencode", item.deviceId, item.projectID, item.projectPath, item.sessionID))) || keys.has(interactionCompositeKeyForItem("permission", item))),
                    pendingQuestions: store.pendingQuestions.filter((item) => item.deviceId !== deviceId || item.projectPath !== projectPath || !scopes.some((scope) => scopeContains(scope, interactionSourceForPending("opencode", item.deviceId, item.projectID, item.projectPath, item.sessionID))) || keys.has(interactionCompositeKeyForItem("question", item))),
                    deferredInboxKeys: store.deferredInboxKeys.filter((key) => {
                        const identity = parseInteractionCompositeKey(key);
                        return !identity
                            || identity.backend !== "opencode"
                            || identity.deviceId !== deviceId
                            || identity.projectPath !== projectPath
                            || keys.has(key);
                    }),
                }));
            }).catch(() => undefined);
        });
        listen("pi_approval_index", (frame) => {
            const nextRefs = parsePiApprovalRefs(frame).filter((ref) => scopes.some((scope) => scopeContains(scope, ref)));
            const deviceId = frameString(frame, "deviceId");
            if (!deviceId) return;
            const retryTimer = retryTimers.get(deviceId);
            if (retryTimer !== undefined) window.clearTimeout(retryTimer);
            retryTimers.delete(deviceId);
            retryAttempts.delete(deviceId);
            const indexVersion = (piIndexVersions.get(deviceId) || 0) + 1;
            piIndexVersions.set(deviceId, indexVersion);
            for (const [key, ref] of refs) {
                if (ref.deviceId !== deviceId) continue;
                refreshControllers.get(key)?.abort();
                refreshControllers.delete(key);
                refreshes.delete(key);
                refVersions.set(key, (refVersions.get(key) || 0) + 1);
                refs.delete(key);
            }
            for (const ref of nextRefs) {
                const key = sourceKey(ref);
                refs.set(key, ref);
                refVersions.set(key, (refVersions.get(key) || 0) + 1);
            }
            const sessionIds = new Set(nextRefs.map((ref) => ref.sessionId));
            useWebStore.setState((store) => ({
                pendingPiApprovals: store.pendingPiApprovals.filter((approval) => approval.deviceId !== deviceId || sessionIds.has(approval.sessionId)),
                deferredInboxKeys: store.deferredInboxKeys.filter((key) => {
                    const identity = parseInteractionCompositeKey(key);
                    return !identity || identity.backend !== "pi" || identity.deviceId !== deviceId || sessionIds.has(identity.sessionId);
                }),
            }));
            const sessions = new Map(nextRefs.map((ref) => [sourceKey(ref), ref]));
            const discover = piBaselineDevices.has(deviceId);
            void Promise.all([...sessions.values()].map((target) => refreshSession(target, discover))).then((results) => {
                if (!isCurrent() || piIndexVersions.get(deviceId) !== indexVersion) return;
                if (results.some((ready) => !ready)) {
                    removeAccountInteractionCoverage("pi", deviceId);
                    piReadyDevices.delete(deviceId);
                    scheduleRetry(deviceId, indexVersion);
                    return;
                }
                retryAttempts.delete(deviceId);
                piBaselineDevices.add(deviceId);
                piReadyDevices.add(deviceId);
                addAccountInteractionCoverage("pi", deviceId);
            });
        });
        listen("pi_approval", (frame) => {
            const target = parseSource(frame, "pi");
            if (!target || !scopes.some((scope) => scopeContains(scope, target))) return;
            const data = typeof frame.body === "string" ? frame.body : JSON.stringify({ body: frame.body ?? frame.payload ?? frame });
            const replacement = parsePiApprovalEvent(data);
            if (!replacement || replacement.sessionId !== target.sessionId) return;
            if (replacement.type === "approval.resync") {
                removeAccountInteractionCoverage("pi", target.deviceId);
                invalidatePiRefreshes(target.deviceId, true);
                retryRefs({ deviceId: target.deviceId });
                return;
            }
            const store = useWebStore.getState();
            const known = new Set(store.pendingPiApprovals.map((approval) => interactionCompositeKeyForItem("pi-approval", approval)));
            const projectPath = target.projectPath
                || getSessionProjectInfo(store.sessionProjectIndex, target.sessionId, target.deviceId)?.projectPath
                || "";
            const projectID = target.projectId
                || getSessionProjectInfo(store.sessionProjectIndex, target.sessionId, target.deviceId)?.projectID;
            const approvals = replacement.approvals.map((approval) => ({
                ...pendingPiApproval(approval, target.deviceId, projectPath),
                projectID,
            }));
            if (!store.replacePendingPiApprovals(target.deviceId, target.sessionId, approvals, { epoch: replacement.epoch, sequence: replacement.sequence })) return;
            for (const approval of approvals) {
                if (!known.has(interactionCompositeKeyForItem("pi-approval", approval))) {
                    notifyRef.current(approval);
                    discoveredRef.current?.(approval);
                }
            }
        });
        listen("pi_session_status", (frame) => {
            const snapshot = parsePiSessionStatusSnapshot(frame);
            if (!snapshot) return;
            const authorized = scopes.some((scope) => scope.backend === "pi" && scope.deviceId === snapshot.deviceId)
                && snapshot.refs.every((ref) => scopes.some((scope) => scopeContains(scope, ref)));
            if (!authorized) return;
            const previous = piStatusVersions.get(snapshot.deviceId);
            if (previous?.epoch === snapshot.epoch && previous.sequence >= snapshot.sequence) return;
            piStatusVersions.set(snapshot.deviceId, { epoch: snapshot.epoch, sequence: snapshot.sequence });
            replacePiRuntimeStatusSnapshot(snapshot.deviceId, snapshot.refs, scopes);
        });
        listen("pi_session_activity", (frame) => {
            const target = parseSource(frame, "pi");
            const epoch = frameString(frame, "epoch");
            const sequence = frame.sequence;
            const status = frame.status;
            if (frame.backend !== "pi" || !target || !target.sessionId.startsWith("pis_") || !target.projectId
                || target.projectPath !== `pi-project:${target.projectId}`
                || !/^[A-Za-z0-9_-]{16,128}$/.test(epoch) || !Number.isSafeInteger(sequence) || Number(sequence) <= 0
                || (status !== "busy" && status !== "idle") || !scopes.some((scope) => scopeContains(scope, target))) return;
            const key = sourceKey(target);
            const previous = piContentVersions.get(key);
            if (previous?.epoch === epoch && previous.sequence >= Number(sequence)) return;
            piContentVersions.delete(key);
            piContentVersions.set(key, { epoch, sequence: Number(sequence) });
            if (piContentVersions.size > 1000) piContentVersions.delete(piContentVersions.keys().next().value!);
            useWebStore.getState().markObservedSessionActivity(target.deviceId, target.sessionId, Date.now());
            publishPiSessionActivity({
                userId: trustedUserId, deviceId: target.deviceId, projectId: target.projectId,
                sessionId: target.sessionId, epoch, sequence: Number(sequence), status,
            });
        });
        listen("source_refresh", (frame) => {
            const target = parseSource(frame);
            if (target?.backend === "pi" && scopes.some((scope) => scope.backend === "pi" && scope.deviceId === target.deviceId)) {
                publishPiSessionActivity({ userId: trustedUserId, deviceId: target.deviceId, reset: true });
            }
        });
        listen("source_ready", (frame) => {
            const target = parseSource(frame);
            if (target?.backend === "opencode") addAccountInteractionCoverage("opencode", target.deviceId);
            if (target?.backend === "pi" && scopes.some((scope) => scope.backend === "pi" && scope.deviceId === target.deviceId)) {
                publishPiSessionActivity({ userId: trustedUserId, deviceId: target.deviceId, reset: true });
            }
        });
        listen("source_offline", (frame) => {
            const target = parseSource(frame);
            if (target) {
                removeAccountInteractionCoverage(target.backend, target.deviceId);
                if (target.backend === "pi") {
                    invalidatePiRefreshes(target.deviceId);
                    piStatusVersions.delete(target.deviceId);
                    clearPiAccountRuntimeStatuses(target.deviceId);
                    publishPiSessionActivity({ userId: trustedUserId, deviceId: target.deviceId, reset: true });
                }
            }
        });
        listen("source_resync", (frame) => {
            const target = parseSource(frame);
            if (target) {
                removeAccountInteractionCoverage(target.backend, target.deviceId);
                if (target.backend === "pi") {
                    invalidatePiRefreshes(target.deviceId);
                    piStatusVersions.delete(target.deviceId);
                    clearPiAccountRuntimeStatuses(target.deviceId);
                    publishPiSessionActivity({ userId: trustedUserId, deviceId: target.deviceId, reset: true });
                }
            }
        });
        source.onerror = () => {
            if (isCurrent()) publishPiSessionActivity({ userId: trustedUserId, deviceId: "", reset: true });
            clearAccountInteractionCoverage();
            invalidatePiRefreshes();
            piStatusVersions.clear();
            clearPiAccountRuntimeStatuses();
        };

        return () => {
            cancelled = true;
            clearAccountInteractionCoverage();
            clearPiAccountRuntimeStatuses();
            for (const controller of refreshControllers.values()) controller.abort();
            for (const timer of retryTimers.values()) window.clearTimeout(timer);
            for (const [type, listener] of listeners) source.removeEventListener(type, listener);
            source.close();
        };
    }, [auth, currentUserId]);
}

function replaceScope(scopes: InteractionSource[]) {
    const store = useWebStore.getState();
    const pendingPermissions = store.pendingPermissions.filter((item) => scopes.some((scope) => scopeContains(scope, {
        backend: "opencode",
        deviceId: item.deviceId,
        projectId: item.projectID || getSessionProjectInfo(store.sessionProjectIndex, item.sessionID, item.deviceId)?.projectID || "",
        projectPath: item.projectPath,
        sessionId: item.sessionID,
        fullDevice: false,
    })));
    const pendingQuestions = store.pendingQuestions.filter((item) => scopes.some((scope) => scopeContains(scope, {
        backend: "opencode",
        deviceId: item.deviceId,
        projectId: item.projectID || getSessionProjectInfo(store.sessionProjectIndex, item.sessionID, item.deviceId)?.projectID || "",
        projectPath: item.projectPath,
        sessionId: item.sessionID,
        fullDevice: false,
    })));
    const pendingPiApprovals = store.pendingPiApprovals.filter((item) => scopes.some((scope) => scopeContains(scope, {
        backend: "pi",
        deviceId: item.deviceId,
        projectId: item.projectID || getSessionProjectInfo(store.sessionProjectIndex, item.sessionId, item.deviceId)?.projectID || "",
        projectPath: item.projectPath,
        sessionId: item.sessionId,
        fullDevice: false,
    })));
    const deferredInboxKeys = store.deferredInboxKeys.filter((key) => {
        const identity = parseInteractionCompositeKey(key);
        if (!identity) return false;
        const matchingSources = scopes.filter((scope) => scope.backend === identity.backend && scope.deviceId === identity.deviceId);
        if (matchingSources.length === 0) return false;
        if (matchingSources.some((scope) => scope.fullDevice || (scope.sessionId && scope.sessionId === identity.sessionId))) return true;
        const projectID = getSessionProjectInfo(store.sessionProjectIndex, identity.sessionId, identity.deviceId)?.projectID;
        if (!projectID) return true;
        return matchingSources.some((scope) => scope.projectId === projectID);
    });
    useWebStore.setState({ pendingPermissions, pendingQuestions, pendingPiApprovals, deferredInboxKeys });
}

type PiSessionStatusSource = InteractionSource & { status: "busy" | "idle" };

function parsePiSessionStatusSnapshot(frame: Record<string, unknown>): {
    deviceId: string;
    epoch: string;
    sequence: number;
    refs: PiSessionStatusSource[];
} | null {
    const deviceId = frameString(frame, "deviceId");
    const epoch = frameString(frame, "epoch");
    const sequence = frame.sequence;
    const values = Array.isArray(frame.refs) ? frame.refs : null;
    if (frame.backend !== "pi" || frame.type !== "session-status-index.replaced" || !deviceId
        || !/^[A-Za-z0-9_-]{16,128}$/.test(epoch) || !Number.isSafeInteger(sequence) || (sequence as number) <= 0
        || !values || values.length > 1000) return null;
    const refs: PiSessionStatusSource[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        if (!isRecord(value)) return null;
        const source = parseSource(value, "pi");
        const status = value.status;
        if (!source || source.deviceId !== deviceId || !source.projectId || !isPiProjectWorkspaceKey(source.projectPath)
            || piProjectIdFromWorkspaceKey(source.projectPath) !== source.projectId || !source.sessionId
            || (status !== "busy" && status !== "idle")) return null;
        const key = sourceKey(source);
        if (seen.has(key)) return null;
        seen.add(key);
        refs.push({ ...source, status });
    }
    return { deviceId, epoch, sequence: sequence as number, refs };
}

function replacePiRuntimeStatusSnapshot(deviceId: string, refs: PiSessionStatusSource[], scopes: InteractionSource[]) {
    useWebStore.setState((store) => {
        const sessionRuntimeStatusByProjectKey = { ...store.sessionRuntimeStatusByProjectKey };
        const piFallbackRuntimeStatusByProjectKey = { ...store.piFallbackRuntimeStatusByProjectKey };
        for (const [projectKey, statuses] of Object.entries(sessionRuntimeStatusByProjectKey)) {
            const target = piRuntimeProjectTarget(projectKey);
            if (!target || target.deviceId !== deviceId) continue;
            const next = { ...statuses };
            for (const sessionId of Object.keys(next)) {
                if (scopes.some((scope) => scopeContains(scope, { ...target, sessionId }))) delete next[sessionId];
            }
            if (Object.keys(next).length > 0) sessionRuntimeStatusByProjectKey[projectKey] = next;
            else delete sessionRuntimeStatusByProjectKey[projectKey];
        }
        for (const [projectKey, statuses] of Object.entries(piFallbackRuntimeStatusByProjectKey)) {
            const target = piRuntimeProjectTarget(projectKey);
            if (!target || target.deviceId !== deviceId) continue;
            const next = { ...statuses };
            for (const sessionId of Object.keys(next)) {
                if (scopes.some((scope) => scopeContains(scope, { ...target, sessionId }))) delete next[sessionId];
            }
            if (Object.keys(next).length > 0) piFallbackRuntimeStatusByProjectKey[projectKey] = next;
            else delete piFallbackRuntimeStatusByProjectKey[projectKey];
        }
        const sessionProjectIndex = { ...store.sessionProjectIndex };
        for (const ref of refs) {
            const projectKey = `${deviceId}:${ref.projectPath}`;
            // The first status index created for a prompt observer describes
            // the state before that prompt was forwarded. Keep the optimistic
            // busy state until prompt acceptance/reconciliation establishes a
            // post-submission status.
            const status = ref.status === "idle"
                && isPiPromptSubmissionInFlight(store.currentUserId, deviceId, ref.sessionId)
                ? "busy"
                : ref.status;
            sessionRuntimeStatusByProjectKey[projectKey] = {
                ...(sessionRuntimeStatusByProjectKey[projectKey] || {}),
                [ref.sessionId]: status,
            };
            piFallbackRuntimeStatusByProjectKey[projectKey] = {
                ...(piFallbackRuntimeStatusByProjectKey[projectKey] || {}),
                [ref.sessionId]: status,
            };
            // Preserve an already-known session title: the status index does
            // not carry titles, and overwriting with a titleless entry would
            // degrade Inbox cards back to raw session IDs.
            const previous = getSessionProjectInfo(sessionProjectIndex, ref.sessionId, deviceId);
            const title = previous?.title?.trim();
            const info = {
                deviceId,
                projectID: ref.projectId || previous?.projectID,
                projectPath: ref.projectPath || previous?.projectPath || "",
                ...(title ? { title } : {}),
            };
            sessionProjectIndex[sessionProjectIndexKey(deviceId, ref.sessionId)] = info;
            if (!sessionProjectIndex[ref.sessionId] || sessionProjectIndex[ref.sessionId].deviceId === deviceId) sessionProjectIndex[ref.sessionId] = info;
        }
        return {
            sessionRuntimeStatusByProjectKey,
            piFallbackRuntimeStatusByProjectKey,
            sessionProjectIndex,
            piAccountStatusDeviceIds: store.piAccountStatusDeviceIds.includes(deviceId)
                ? store.piAccountStatusDeviceIds
                : [...store.piAccountStatusDeviceIds, deviceId],
        };
    });
}

function prunePiRuntimeStatuses(scopes: InteractionSource[]) {
    useWebStore.setState((store) => {
        const prune = (source: Record<string, Record<string, SessionStatusType>>) => {
            const nextSource = { ...source };
            for (const [projectKey, statuses] of Object.entries(nextSource)) {
                const target = piRuntimeProjectTarget(projectKey);
                if (!target) continue;
                const next = Object.fromEntries(Object.entries(statuses).filter(([sessionId]) =>
                    scopes.some((scope) => scopeContains(scope, { ...target, sessionId }))));
                if (Object.keys(next).length > 0) nextSource[projectKey] = next;
                else delete nextSource[projectKey];
            }
            return nextSource;
        };
        return {
            sessionRuntimeStatusByProjectKey: prune(store.sessionRuntimeStatusByProjectKey),
            piFallbackRuntimeStatusByProjectKey: prune(store.piFallbackRuntimeStatusByProjectKey),
        };
    });
}

function clearPiAccountRuntimeStatuses(deviceId?: string) {
    useWebStore.setState((store) => {
        const sessionRuntimeStatusByProjectKey = { ...store.sessionRuntimeStatusByProjectKey };
        for (const projectKey of Object.keys(sessionRuntimeStatusByProjectKey)) {
            const target = piRuntimeProjectTarget(projectKey);
            if (target && (!deviceId || target.deviceId === deviceId)) delete sessionRuntimeStatusByProjectKey[projectKey];
        }
        for (const [projectKey, statuses] of Object.entries(store.piFallbackRuntimeStatusByProjectKey)) {
            const target = piRuntimeProjectTarget(projectKey);
            if (target && (!deviceId || target.deviceId === deviceId)) sessionRuntimeStatusByProjectKey[projectKey] = statuses;
        }
        return {
            sessionRuntimeStatusByProjectKey,
            piAccountStatusDeviceIds: store.piAccountStatusDeviceIds.filter((id) => deviceId ? id !== deviceId : false),
        };
    });
}

function piRuntimeProjectTarget(projectKey: string): InteractionSource | undefined {
    const marker = ":pi-project:";
    const separator = projectKey.indexOf(marker);
    if (separator <= 0) return undefined;
    const deviceId = projectKey.slice(0, separator);
    const projectPath = projectKey.slice(separator + 1);
    const projectId = piProjectIdFromWorkspaceKey(projectPath);
    if (!deviceId || !projectId) return undefined;
    return { backend: "pi", deviceId, projectId, projectPath, sessionId: "", fullDevice: false };
}

function piApprovalCursorKey(deviceId: string, sessionId: string) {
    return `${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`;
}

function parseScopes(frame: Record<string, unknown>): InteractionSource[] | null {
    const raw = Array.isArray(frame.scopes) ? frame.scopes : null;
    if (!raw) return null;
    return raw.flatMap((value) => {
        const source = isRecord(value) ? parseSource(value) : null;
        return source ? [source] : [];
    });
}

function parsePiApprovalRefs(frame: Record<string, unknown>): InteractionSource[] {
    const values = Array.isArray(frame.refs) ? frame.refs : [];
    const result: InteractionSource[] = [];
    for (const value of values) {
        if (!isRecord(value)) continue;
        const source = parseSource({ ...frame, ...value }, "pi");
        if (source && typeof value.pendingCount === "number" && value.pendingCount > 0 && source.sessionId) result.push(source);
    }
    return result;
}

function parseSource(frame: Record<string, unknown>, fallbackBackend?: AccountInteractionBackend): InteractionSource | undefined {
    const backendValue = frameString(frame, "backend", "source");
    const backend = backendValue === "opencode" || backendValue === "pi" ? backendValue : fallbackBackend;
    const deviceId = frameString(frame, "deviceId");
    const sessionId = frameString(frame, "sessionId", "sessionID");
    if (!backend || !deviceId) return undefined;
    return {
        backend,
        deviceId,
        projectId: frameString(frame, "projectId", "projectID"),
        projectPath: frameString(frame, "projectPath"),
        sessionId,
        fullDevice: frame.fullDevice === true,
    };
}

function scopeContains(scope: InteractionSource, target: InteractionSource) {
    if (scope.backend !== target.backend || scope.deviceId !== target.deviceId) return false;
    if (scope.fullDevice) return true;
    if (scope.sessionId) return scope.sessionId === target.sessionId;
    if (scope.projectId) return scope.projectId === target.projectId;
    return false;
}

function sameSource(left: InteractionSource, right: InteractionSource) {
    return left.backend === right.backend
        && left.deviceId === right.deviceId
        && (!right.projectId || left.projectId === right.projectId)
        && (!right.projectPath || left.projectPath === right.projectPath)
        && (!right.sessionId || left.sessionId === right.sessionId);
}

function sourceKey(source: InteractionSource) {
    return [source.backend, source.deviceId, source.projectId, source.projectPath, source.sessionId].map(encodeURIComponent).join(":");
}

function rememberEventSource(event: OpencodeEvent) {
    const deviceId = event.deviceId;
    const sessionID = event.sessionID;
    if (!deviceId || !sessionID || (!event.projectID && !event.projectPath)) return;
    useWebStore.setState((store) => {
        const previous = getSessionProjectInfo(store.sessionProjectIndex, sessionID, deviceId);
        const info = {
            ...previous,
            deviceId,
            projectID: event.projectID || previous?.projectID,
            projectPath: event.projectPath || previous?.projectPath || "",
        };
        const sessionProjectIndex = { ...store.sessionProjectIndex, [sessionProjectIndexKey(deviceId, sessionID)]: info };
        if (!store.sessionProjectIndex[sessionID] || store.sessionProjectIndex[sessionID].deviceId === deviceId) sessionProjectIndex[sessionID] = info;
        return { sessionProjectIndex };
    });
}

function interactionSourceForOpencodeEvent(event: OpencodeEvent): InteractionSource {
    return interactionSourceForPending("opencode", event.deviceId || "", event.projectID, event.projectPath, event.sessionID || "");
}

function interactionSourceForPending(backend: AccountInteractionBackend, deviceId: string, projectId: string | undefined, projectPath: string | undefined, sessionId: string): InteractionSource {
    return { backend, deviceId, projectId: projectId || "", projectPath: projectPath || "", sessionId, fullDevice: false };
}

function parseFrame(value: unknown): Record<string, unknown> | null {
    if (isRecord(value)) return value;
    if (typeof value !== "string") return null;
    if (!value.trim()) return {};
    try {
        const parsed: unknown = JSON.parse(value);
        return isRecord(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function frameString(frame: Record<string, unknown>, ...keys: string[]) {
    for (const key of keys) if (typeof frame[key] === "string") return frame[key] as string;
    return "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
