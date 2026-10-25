import { useEffect, useRef } from "react";
import {
    IncompleteCatalogError,
    isPiProjectWorkspaceKey,
    isValidPiSessionId,
    listPiProjects,
    listProjectSessionCatalog,
    type ProjectResource,
    type SessionResource,
} from "./api";
import { subscribeToIndexedDbPurgeSignals } from "./indexedDbStorage";
import { commitPiChatHistoryResult, fetchPiChatHistoryDelta } from "./piChatCache";
import { subscribePiSessionActivity } from "./piSessionActivity";
import { recentSessionCandidates } from "./recentDeviceSessions";
import { sessionKey } from "./sessionKeys";
import { useWebStore } from "./store";

export type UsePiRecentSessionsOptions = {
    auth: string;
    userId: string;
    deviceIds: string[];
    projectResources: ProjectResource[];
    sessionResources: SessionResource[];
    projectsAuthoritativelyFetched: boolean;
    sessionsAuthoritativelyFetched: boolean;
    refreshProjectResources: (options?: { signal?: AbortSignal; throwOnError?: boolean }) => Promise<unknown>;
    refreshSessionResources: (options?: { signal?: AbortSignal }) => Promise<void>;
};

type Schedule = { due: number; notBefore: number; version: number; failures: number };
const METADATA_TTL = 30_000;
// 空项目没有会话可以产生活动提示。一次权威空目录后延长扫描间隔，避免
// 每 30 秒为一个确定为空的工作区根目录重复请求（ADR-0138）。
const EMPTY_PROJECT_TTL = 5 * 60_000;
const HISTORY_TTL = 60_000;
const PREVIEW_LIMIT = 20;
// 元数据任务之间的最小间隔。必须足够小，才能让全部项目在一个 30 秒周期内
// 跑完；否则任务队列会永久饱和，页面会一直看到请求。
const METADATA_PACE = 250;
// 正文读取较贵，保留原来的 2 秒间隔。
const HISTORY_PACE = 2_000;
// 目录扫描完成后短暂等待，再把结果汇总为一次资源列表刷新。
const RESOURCE_SETTLE = 750;

// This scheduler owns no session bodies or selection state. All writes go through
// the shared cache, after the resource lists have confirmed authorization.
export function usePiRecentSessions(options: UsePiRecentSessionsOptions): void {
    const latest = useRef(options);
    latest.current = options;
    const devices = useWebStore((state) => state.devices);
    const devicesLoaded = useWebStore((state) => state.devicesLoaded);
    const deviceIdsKey = JSON.stringify(devicesLoaded ? devices
        .filter((device) => options.deviceIds.includes(device.id) && device.online && !device.revoked)
        .map((device) => device.id).sort() : []);
    // Keep the slot across effect generations, including transports slow to abort.
    const inFlight = useRef(false);
    const wake = useRef<() => void>(() => {});

    useEffect(() => {
        const deviceIds: string[] = JSON.parse(deviceIdsKey);
        if (options.auth !== "authenticated" || !options.userId || !deviceIds.length) return;
        const userId = options.userId;
        // Coalesce brief navigation/initial hydration before starting background reads.
        const activationAt = Date.now() + 1000;
        let disposed = false;
        let generation = 0;
        let controller: AbortController | undefined;
        let requestAuthorized: (() => boolean) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timerAt = Infinity;
        let reauthorize = false;
        const schedules = new Map<string, Schedule>();
        const dirtySessions = new Map<string, { deviceId: string; sessionId: string }>();
        // 目录扫描只负责让 Cloud 更新元数据；资源列表在整批扫描结束后统一读取一次。
        let projectResourcesDirty = false;
        let sessionResourcesDirty = false;
        const keyFor = (kind: string, deviceId = "", id = "") => JSON.stringify([kind, deviceId, id]);
        const resourcesKey = keyFor("resources");
        const scheduleFor = (key: string) => {
            let entry = schedules.get(key);
            if (!entry) {
                entry = { due: 0, notBefore: activationAt, version: 0, failures: 0 };
                schedules.set(key, entry);
            }
            return entry;
        };
        const active = () => !disposed && document.visibilityState !== "hidden" && navigator.onLine !== false
            && latest.current.auth === "authenticated" && latest.current.userId === userId
            && deviceIds.some((id) => latest.current.deviceIds.includes(id))
            && useWebStore.getState().currentUserId === userId;
        const authorizedDevice = (deviceId: string) => active() && deviceIds.includes(deviceId) && latest.current.deviceIds.includes(deviceId)
            && useWebStore.getState().devices.some((device) => device.id === deviceId && device.online && !device.revoked);
        const projects = () => latest.current.projectResources.filter((project) => authorizedDevice(project.deviceId)
            && isPiProjectWorkspaceKey(project.directory));
        const authorizedSession = (deviceId: string, sessionId: string) => authorizedDevice(deviceId)
            && latest.current.sessionResources.some((session) => session.deviceId === deviceId && session.id === sessionId
                && isValidPiSessionId(session.id) && session.preferenceState !== "archived"
                && !session.parentID && !session.parentId && !session.parent_id && session.parentState !== "child"
                && projects().some((project) => project.deviceId === deviceId
                    && (session.projectId ? project.id === session.projectId : project.directory === session.directory)));

        const schedule = (delay = 0) => {
            if (!active()) return;
            const at = Date.now() + delay;
            if (timer !== undefined && timerAt <= at) return;
            if (timer !== undefined) clearTimeout(timer);
            timerAt = at;
            timer = setTimeout(() => {
                timer = undefined;
                timerAt = Infinity;
                void run();
            }, delay);
        };
        const invalidate = (key: string, delay: number) => {
            const entry = scheduleFor(key);
            entry.version++;
            entry.due = Math.min(entry.due || Infinity, Date.now() + delay);
        };
        const markResourcesDirty = (kind: "projects" | "sessions") => {
            if (kind === "projects") projectResourcesDirty = true;
            else sessionResourcesDirty = true;
            const entry = scheduleFor(resourcesKey);
            entry.version++;
            // 尾部合并：每来一个目录任务就顺延，确保最后只刷新一次。
            entry.due = Date.now() + RESOURCE_SETTLE;
            schedule(RESOURCE_SETTLE);
        };
        const interrupt = () => {
            generation++;
            controller?.abort();
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            timerAt = Infinity;
        };

        const run = async () => {
            if (!active()) return;
            if (inFlight.current) { schedule(1000); return; }
            type Job = { key: string; kind: "metadata" | "history"; ttl: number; authorized?: () => boolean; run: (signal: AbortSignal, current: () => boolean) => Promise<number | void> };
            const jobs: Job[] = [];
            const resourcesReady = latest.current.projectsAuthoritativelyFetched && latest.current.sessionsAuthoritativelyFetched;
            if (reauthorize || !resourcesReady) {
                const key = keyFor("authorization");
                // Bootstrap and swallowed resource errors must not become a retry loop.
                const entry = scheduleFor(key);
                if (!reauthorize && entry.due === 0) entry.due = Date.now() + 5000;
                jobs.push({ key, kind: "metadata", ttl: 5000, run: async (signal, current) => {
                    await latest.current.refreshProjectResources({ signal, throwOnError: true });
                    if (!current()) return;
                    await latest.current.refreshSessionResources({ signal });
                    if (current()) {
                        reauthorize = false;
                        projectResourcesDirty = false;
                        sessionResourcesDirty = false;
                    }
                } });
            } else {
                for (const deviceId of deviceIds.filter(authorizedDevice)) {
                    jobs.push({ key: keyFor("devices", deviceId), kind: "metadata", ttl: METADATA_TTL, run: async (signal, current) => {
                        await listPiProjects(deviceId, { signal });
                        if (current() && authorizedDevice(deviceId)) markResourcesDirty("projects");
                    } });
                }
                for (const project of projects()) {
                    jobs.push({ key: keyFor("projects", project.deviceId, project.id), kind: "metadata", ttl: METADATA_TTL,
                        authorized: () => projects().some((item) => item.id === project.id && item.deviceId === project.deviceId), run: async (signal, current) => {
                        let empty = false;
                        try {
                            const catalog = await listProjectSessionCatalog(project.id, project.deviceId, "active", undefined, { signal });
                            empty = catalog.items.length === 0;
                        } catch (error) {
                            // Incomplete catalogs can still have upserted safe partial metadata.
                            if (!(error instanceof IncompleteCatalogError)) throw error;
                        }
                        if (current() && projects().some((item) => item.id === project.id && item.deviceId === project.deviceId)) {
                            markResourcesDirty("sessions");
                        }
                        return empty ? EMPTY_PROJECT_TTL : undefined;
                    } });
                }
                if (projectResourcesDirty || sessionResourcesDirty) {
                    jobs.push({ key: resourcesKey, kind: "metadata", ttl: METADATA_TTL, run: async (signal, current) => {
                        const needProjects = projectResourcesDirty;
                        const needSessions = sessionResourcesDirty;
                        try {
                            if (needProjects) await latest.current.refreshProjectResources({ signal, throwOnError: true });
                            if (current() && needSessions) await latest.current.refreshSessionResources({ signal });
                        } catch (error) {
                            // 失败时保留脏标记，由资源任务的重试继续刷新。
                            if (needProjects) projectResourcesDirty = true;
                            if (needSessions) sessionResourcesDirty = true;
                            throw error;
                        }
                        if (current()) {
                            if (needProjects) projectResourcesDirty = false;
                            if (needSessions) sessionResourcesDirty = false;
                        }
                    } });
                }
                // 资源列表刷新是目录扫描的收尾步骤。它未完成时先不安排正文读取，
                // 否则大量可见卡片会把收尾请求一直压到队列后面。正文任务仍然保留
                // 调度记录，收尾完成后不会因为记录被清空而立即重拉。
                const historyJobs: Job[] = [];
                const state = useWebStore.getState();
                // 只预取当前视口内的卡片。没有可见会话时只刷新元数据，
                // 不再为整页看不见的最近会话拉取正文。
                const visibleKeys = new Set(state.visibleSessionKeys);
                const recent = deviceIds.flatMap((deviceId) => recentSessionCandidates(deviceId,
                    latest.current.sessionResources, Date.now(), projects(), [], state.messagesBySessionKey, state.observedSessionActivityByKey))
                    .sort((a, b) => b.activityTime - a.activityTime)
                    .filter((session) => authorizedSession(session.deviceId, session.id))
                    .filter((session) => visibleKeys.has(sessionKey(session.deviceId, session.id)))
                    .slice(0, PREVIEW_LIMIT);
                const targets = new Map(recent.map((session) => [sessionKey(session.deviceId, session.id), { deviceId: session.deviceId, sessionId: session.id }]));
                for (const [key, target] of dirtySessions) {
                    if (authorizedSession(target.deviceId, target.sessionId) && visibleKeys.has(key)) targets.set(key, target);
                }
                for (const [key, { deviceId, sessionId }] of targets) {
                    historyJobs.push({ key: keyFor("history", deviceId, sessionId), kind: "history", ttl: HISTORY_TTL,
                        authorized: () => authorizedSession(deviceId, sessionId), run: async (signal, current) => {
                        const dirty = dirtySessions.get(key);
                        const loaded = await fetchPiChatHistoryDelta(userId, deviceId, sessionId, { signal });
                        if (!current() || !loaded) return;
                        if (!authorizedSession(deviceId, sessionId) || !latest.current.sessionsAuthoritativelyFetched
                            || !latest.current.projectsAuthoritativelyFetched) throw new Error("Recent authorization changed");
                        commitPiChatHistoryResult(userId, deviceId, sessionId, loaded);
                        if (dirtySessions.get(key) === dirty) dirtySessions.delete(key);
                    } });
                }
                const liveKeys = new Set([...jobs, ...historyJobs].map((job) => job.key));
                for (const target of dirtySessions.values()) liveKeys.add(keyFor("history", target.deviceId, target.sessionId));
                for (const key of schedules.keys()) {
                    if (key !== keyFor("authorization") && !liveKeys.has(key)) schedules.delete(key);
                }
                if (!projectResourcesDirty && !sessionResourcesDirty) jobs.push(...historyJobs);
            }
            jobs.sort((a, b) => {
                const left = scheduleFor(a.key), right = scheduleFor(b.key);
                return Math.max(left.due, left.notBefore) - Math.max(right.due, right.notBefore);
            });
            const job = jobs[0];
            if (!job) { schedule(METADATA_TTL); return; }
            const entry = scheduleFor(job.key);
            const delay = Math.max(entry.due, entry.notBefore) - Date.now();
            if (delay > 0) { schedule(delay); return; }
            const version = entry.version;
            const startedGeneration = generation;
            const requestController = new AbortController();
            controller = requestController;
            requestAuthorized = job.authorized;
            const current = () => active() && generation === startedGeneration && !requestController.signal.aborted;
            const timeout = setTimeout(() => requestController.abort(), 20_000);
            inFlight.current = true;
            try {
                const nextTtl = await job.run(requestController.signal, current);
                if (generation !== startedGeneration || disposed) return;
                if (requestController.signal.aborted) throw new Error("Recent request timed out");
                entry.failures = 0;
                entry.notBefore = Date.now() + (job.kind === "history" ? HISTORY_PACE : METADATA_PACE);
                // Hints arriving during a read belong to the next read, not this one.
                if (entry.version === version) {
                    entry.due = Date.now() + (typeof nextTtl === "number" ? nextTtl : job.ttl);
                }
            } catch {
                if (generation !== startedGeneration || disposed) return;
                entry.failures++;
                entry.notBefore = Date.now() + Math.min(60_000, 5000 * 2 ** Math.min(entry.failures - 1, 4));
                if (entry.version === version) entry.due = entry.notBefore;
            } finally {
                clearTimeout(timeout);
                if (controller === requestController) {
                    controller = undefined;
                    requestAuthorized = undefined;
                }
                inFlight.current = false;
                schedule();
            }
        };

        const unsubscribe = subscribePiSessionActivity((event) => {
            if (event.userId !== userId || (event.deviceId && !authorizedDevice(event.deviceId))) return;
            if (event.reset) {
                interrupt();
                reauthorize = true;
                schedules.clear();
                dirtySessions.clear();
                schedule(1000);
                return;
            }
            if (!active() || !event.deviceId) return;
            const session = latest.current.sessionResources.find((item) => item.deviceId === event.deviceId && item.id === event.sessionId);
            const project = projects().find((item) => item.deviceId === event.deviceId
                && (item.id === (event.projectId || session?.projectId) || (!event.projectId && item.directory === session?.directory)));
            // 已知会话的活动提示只改变运行状态，目录内容不会变。只有发现新会话时
            // 才重拉目录；其余交给 30 秒 TTL，避免每条状态推送都触发一次全量拉取。
            if (!session) {
                invalidate(project ? keyFor("projects", event.deviceId, project.id) : keyFor("devices", event.deviceId), 1000);
            }
            if (event.sessionId && isValidPiSessionId(event.sessionId)) {
                const key = sessionKey(event.deviceId, event.sessionId);
                dirtySessions.delete(key);
                dirtySessions.set(key, { deviceId: event.deviceId, sessionId: event.sessionId });
                if (dirtySessions.size > PREVIEW_LIMIT) dirtySessions.delete(dirtySessions.keys().next().value!);
                invalidate(keyFor("history", event.deviceId, event.sessionId), 2000);
            }
            schedule(1000);
        });
        const unsubscribePurge = subscribeToIndexedDbPurgeSignals((signal) => {
            if ("ownerUserId" in signal && signal.ownerUserId) return;
            if (signal.scope !== "global" && signal.scope !== "device" && signal.scope !== "project" && signal.scope !== "session") return;
            if ("deviceId" in signal && !deviceIds.includes(signal.deviceId)) return;
            interrupt();
            reauthorize = true;
            schedules.clear();
            dirtySessions.clear();
            schedule(1000);
        });
        const onVisibility = () => {
            interrupt();
            if (active()) {
                reauthorize = true;
                schedules.clear();
                schedule(1000);
            }
        };
        document.addEventListener("visibilitychange", onVisibility);
        window.addEventListener("offline", onVisibility);
        window.addEventListener("online", onVisibility);
        const unsubscribeStore = useWebStore.subscribe((state, previous) => {
            if (state.currentUserId !== previous.currentUserId || state.devices !== previous.devices || state.devicesLoaded !== previous.devicesLoaded) {
                if (state.currentUserId !== userId || !state.devicesLoaded || deviceIds.some((id) => !authorizedDevice(id))) interrupt();
            }
        });
        wake.current = () => {
            if (controller && requestAuthorized && !requestAuthorized()) interrupt();
            schedule();
        };
        schedule();
        return () => {
            disposed = true;
            interrupt();
            wake.current = () => {};
            unsubscribe();
            unsubscribePurge();
            unsubscribeStore();
            document.removeEventListener("visibilitychange", onVisibility);
            window.removeEventListener("offline", onVisibility);
            window.removeEventListener("online", onVisibility);
        };
    }, [options.auth, options.userId, deviceIdsKey]);

    // 视口变化后重新调度：新进入视口的会话需要立即预取。
    const visibleSessionKeysSignature = useWebStore((state) => state.visibleSessionKeys.join("\u0000"));
    useEffect(() => { wake.current(); }, [options.projectResources, options.sessionResources,
        options.projectsAuthoritativelyFetched, options.sessionsAuthoritativelyFetched,
        visibleSessionKeysSignature]);
}
