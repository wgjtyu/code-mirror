import { type RefObject, useCallback, useEffect, useRef } from "react";
import { type CloudNotification, type CreateCloudNotification, clearNotifications, createNotification as createCloudNotification, deleteNotification, listNotifications, markNotificationsRead as markCloudNotificationsRead, notificationEventsURL } from "./api";
import { clientID } from "./clientIdentity";
import { type CurrentUser } from "./api";
import { isInboxInteractionNotification } from "./notificationDisplay";
import { type NotificationHistoryItem, useWebStore } from "./store";

type Presentation = (notification: NotificationHistoryItem) => void;
type Identity = { userID: string; epoch: number };
type PendingCreate = Identity & { payload: CreateCloudNotification };
type PendingDelete = Identity & { id: string };
type PendingRead = Identity & { cutoff: number | null; inFlight: boolean };

function historyItem(notification: CloudNotification): NotificationHistoryItem {
  return {
    id: notification.id, sourceKey: notification.sourceKey, kind: notification.kind, title: notification.title,
    message: notification.message, color: notification.color, target: notification.target,
    createdAt: Date.parse(notification.createdAt) || Date.now(), createdRevision: notification.createdRevision,
    readAt: notification.readAt ? Date.parse(notification.readAt) || Date.now() : undefined,
  };
}

function localItem(payload: CreateCloudNotification): NotificationHistoryItem {
  return { ...payload, id: `local:${payload.sourceKey}`, createdAt: Date.now() };
}

export function useCloudNotifications({ currentUser, presentRef }: { currentUser: CurrentUser | null; presentRef: RefObject<Presentation> }) {
  const active = useRef<Identity>({ userID: "", epoch: 0 });
  const currentUserID = currentUser?.id || "";
  if (active.current.userID !== currentUserID) active.current = { userID: currentUserID, epoch: active.current.epoch + 1 };
  const revision = useRef(0);
  const snapshotRevision = useRef(0);
  const knownIDs = useRef(new Set<string>());
  const knownSourceKeys = useRef(new Set<string>());
  const presented = useRef(new Set<string>());
  const removedIDs = useRef(new Set<string>());
  const removedSourceKeys = useRef(new Set<string>());
  const pendingCreates = useRef<PendingCreate[]>([]);
  const pendingDeletes = useRef<PendingDelete[]>([]);
  const pendingRead = useRef<PendingRead | null>(null);
  const refreshController = useRef<AbortController | null>(null);

  const isActive = useCallback((identity: Identity) => active.current.userID === identity.userID && active.current.epoch === identity.epoch, []);
  const remember = useCallback((item: NotificationHistoryItem) => {
    knownIDs.current.add(item.id);
    if (item.sourceKey) knownSourceKeys.current.add(item.sourceKey);
  }, []);
  const present = useCallback((item: NotificationHistoryItem) => {
    if (presented.current.has(item.id) || (item.sourceKey && presented.current.has(item.sourceKey))) return;
    presented.current.add(item.id);
    if (item.sourceKey) presented.current.add(item.sourceKey);
    presentRef.current?.(item);
  }, [presentRef]);
  const removeSource = useCallback((sourceKey: string) => {
    const state = useWebStore.getState();
    const items = state.notificationHistory.filter((item) => item.sourceKey !== sourceKey);
    state.setNotificationSnapshot(items, items.filter((item) => !item.readAt).length);
  }, []);
  const removeLocalSource = useCallback((sourceKey: string) => {
    useWebStore.getState().removeNotificationHistory(`local:${sourceKey}`);
  }, []);

  const retryPendingRead = useCallback(() => {
    const read = pendingRead.current;
    if (!read || read.inFlight || !isActive(read) || read.cutoff === null) return;
    read.inFlight = true;
    void markCloudNotificationsRead(read.cutoff).then(() => {
      if (pendingRead.current === read && isActive(read)) pendingRead.current = null;
    }).catch(() => {
      if (pendingRead.current === read && isActive(read)) read.inFlight = false;
    });
  }, [isActive]);

  const applySnapshot = useCallback((snapshot: Awaited<ReturnType<typeof listNotifications>>, identity: Identity, live: boolean) => {
    if (!isActive(identity) || snapshot.revision < snapshotRevision.current) return;
    snapshotRevision.current = snapshot.revision;
    revision.current = Math.max(revision.current, snapshot.revision);
    const items = snapshot.notifications.map(historyItem).filter((item) => !removedIDs.current.has(item.id) && !removedSourceKeys.current.has(item.sourceKey || ""));
    // 交互通知只保留 Cloud 记录用于推送，不进入通知中心历史与未读计数（ADR-0091）。
    const storedItems = items.filter((item) => !isInboxInteractionNotification(item));
    const newItems = live ? items.filter((item) => !knownIDs.current.has(item.id) && !knownSourceKeys.current.has(item.sourceKey || "")) : [];
    for (const item of items) remember(item);
    useWebStore.getState().setNotificationSnapshot(storedItems, storedItems.filter((item) => !item.readAt).length);
    for (const item of newItems) present(item);
    const read = pendingRead.current;
    if (read && read.epoch === identity.epoch && read.userID === identity.userID && read.cutoff === null) {
      read.cutoff = snapshot.revision;
      useWebStore.getState().markNotificationHistoryReadThrough(read.cutoff);
    }
    retryPendingRead();
  }, [isActive, present, remember, retryPendingRead]);

  const refresh = useCallback(async (live = true) => {
    const identity = active.current;
    if (!identity.userID) return false;
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    try {
      const snapshot = await listNotifications({ signal: controller.signal });
      if (refreshController.current !== controller || !isActive(identity)) return false;
      applySnapshot(snapshot, identity, live);
      return true;
    } catch {
      return false;
    } finally {
      if (refreshController.current === controller) refreshController.current = null;
    }
  }, [applySnapshot, isActive]);

  const queueDelete = useCallback((entry: PendingDelete) => {
    if (isActive(entry) && !pendingDeletes.current.some((pending) => pending.id === entry.id && pending.userID === entry.userID && pending.epoch === entry.epoch)) pendingDeletes.current.push(entry);
  }, [isActive]);
  const flushPendingDeletes = useCallback(async () => {
    const queued = pendingDeletes.current;
    pendingDeletes.current = [];
    for (const entry of queued) {
      if (!isActive(entry)) continue;
      try {
        await deleteNotification(entry.id);
      } catch {
        queueDelete(entry);
      }
    }
  }, [isActive, queueDelete]);

  const sendCreate = useCallback(async (entry: PendingCreate) => {
    if (!isActive(entry)) return false;
    try {
      const result = await createCloudNotification(entry.payload);
      if (!isActive(entry)) return false;
      const item = historyItem(result.notification);
      // 交互通知跳过本地历史写入；Cloud 创建已完成，推送不受影响（ADR-0091）。
      if (isInboxInteractionNotification(item)) {
        remember(item);
        return true;
      }
      if (result.notification.deletedAt) {
        removeSource(entry.payload.sourceKey);
        return true;
      }
      if (result.revision < snapshotRevision.current) {
        const localID = `local:${entry.payload.sourceKey}`;
        const hasServerItem = useWebStore.getState().notificationHistory.some((current) => current.sourceKey === entry.payload.sourceKey && current.id !== localID);
        if (!hasServerItem) removeLocalSource(entry.payload.sourceKey);
        return true;
      }
      revision.current = Math.max(revision.current, result.revision);
      if (removedIDs.current.has(item.id) || removedSourceKeys.current.has(item.sourceKey || "")) {
        void deleteNotification(item.id).catch(() => {
          if (isActive(entry)) queueDelete({ ...entry, id: item.id });
        });
      } else {
        const wasKnown = knownIDs.current.has(item.id) || knownSourceKeys.current.has(item.sourceKey || "");
        remember(item);
        useWebStore.getState().upsertNotificationHistory(item);
        if (!wasKnown) present(item);
      }
      return true;
    } catch {
      return false;
    }
  }, [isActive, present, queueDelete, remember, removeLocalSource, removeSource]);
  const flushPendingCreates = useCallback(async () => {
    const queued = pendingCreates.current;
    pendingCreates.current = [];
    for (const entry of queued) {
      if (!isActive(entry)) continue;
      const sent = await sendCreate(entry);
      if (!isActive(entry) || sent) continue;
      if (!pendingCreates.current.some((pending) => pending.payload.sourceKey === entry.payload.sourceKey && pending.epoch === entry.epoch)) pendingCreates.current.push(entry);
    }
  }, [isActive, sendCreate]);

  useEffect(() => {
    const identity = active.current;
    revision.current = 0;
    snapshotRevision.current = 0;
    knownIDs.current.clear();
    knownSourceKeys.current.clear();
    presented.current.clear();
    removedIDs.current.clear();
    removedSourceKeys.current.clear();
    pendingCreates.current = [];
    pendingDeletes.current = [];
    pendingRead.current = null;
    refreshController.current?.abort();
    useWebStore.getState().setNotificationSnapshot([], 0);
    if (!identity.userID) return;
    let events: EventSource | undefined;
    let disposed = false;
    let bootstrapped = false;
    let starting = false;
    let queuedBootstrap = false;
    const ensureStarted = async () => {
      if (disposed || !isActive(identity)) return;
      if (starting) {
        queuedBootstrap = true;
        return;
      }
      starting = true;
      await Promise.resolve();
      const ready = !disposed && isActive(identity) && await refresh(false);
      starting = false;
      if (!ready) {
        if (queuedBootstrap && !disposed && isActive(identity)) {
          queuedBootstrap = false;
          void ensureStarted();
        }
        return;
      }
      bootstrapped = true;
      events = new EventSource(notificationEventsURL(clientID()), { withCredentials: true });
      events.addEventListener("revision", (event) => {
        try {
          const nextRevision = Number(JSON.parse((event as MessageEvent<string>).data).revision);
          if (Number.isFinite(nextRevision) && nextRevision > snapshotRevision.current) reconcile();
        } catch {
          // A lifecycle reconciliation will recover from malformed invalidations.
        }
      });
      events.onerror = reconcile;
      void flushPendingCreates();
      void flushPendingDeletes();
      retryPendingRead();
    };
    const reconcile = () => {
      if (!bootstrapped) {
        void ensureStarted();
        return;
      }
      void refresh(true);
      void flushPendingCreates();
      void flushPendingDeletes();
      retryPendingRead();
    };
    const visible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    window.addEventListener("online", reconcile);
    window.addEventListener("pageshow", reconcile);
    document.addEventListener("visibilitychange", visible);
    void ensureStarted();
    return () => {
      disposed = true;
      events?.close();
      window.removeEventListener("online", reconcile);
      window.removeEventListener("pageshow", reconcile);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [currentUserID, flushPendingCreates, flushPendingDeletes, isActive, refresh, retryPendingRead]);

  const { userID: createUserID, epoch: createEpoch } = active.current;
  const createNotification = useCallback(async (payload: CreateCloudNotification, options?: { suppressPresent?: boolean }) => {
    const entry = { payload, userID: createUserID, epoch: createEpoch };
    if (!entry.userID || !isActive(entry)) return;
    const item = localItem(payload);
    if (!knownSourceKeys.current.has(payload.sourceKey)) {
      remember(item);
      if (!isInboxInteractionNotification(item)) {
        useWebStore.getState().upsertNotificationHistory(item);
        if (!options?.suppressPresent) present(item);
      }
    }
    if (!await sendCreate(entry) && isActive(entry) && !pendingCreates.current.some((pending) => pending.payload.sourceKey === payload.sourceKey && pending.epoch === entry.epoch)) pendingCreates.current.push(entry);
  }, [createEpoch, createUserID, isActive, present, remember, sendCreate]);
  const markNotificationsRead = useCallback(() => {
    const identity = { userID: createUserID, epoch: createEpoch };
    if (!identity.userID || !isActive(identity)) return;
    const read = { ...identity, cutoff: revision.current || null, inFlight: false };
    pendingRead.current = read;
    if (read.cutoff !== null) useWebStore.getState().markNotificationHistoryReadThrough(read.cutoff);
    retryPendingRead();
  }, [createEpoch, createUserID, isActive, retryPendingRead]);
  const removeNotificationHistory = useCallback((id: string) => {
    const identity = { userID: createUserID, epoch: createEpoch };
    if (!identity.userID || !isActive(identity)) return;
    const item = useWebStore.getState().notificationHistory.find((candidate) => candidate.id === id);
    removedIDs.current.add(id);
    if (item?.sourceKey) removedSourceKeys.current.add(item.sourceKey);
    useWebStore.getState().removeNotificationHistory(id);
    if (id.startsWith("local:")) return;
    void deleteNotification(id).catch(() => {
      if (!isActive(identity)) return;
      removedIDs.current.delete(id);
      if (item?.sourceKey) removedSourceKeys.current.delete(item.sourceKey);
      void refresh(false);
    });
  }, [createEpoch, createUserID, isActive, refresh]);
  const clearNotificationHistory = useCallback(() => {
    const identity = { userID: createUserID, epoch: createEpoch };
    if (!identity.userID || !isActive(identity)) return;
    const throughRevision = revision.current;
    const removed = useWebStore.getState().notificationHistory;
    for (const item of removed) {
      removedIDs.current.add(item.id);
      if (item.sourceKey) removedSourceKeys.current.add(item.sourceKey);
    }
    useWebStore.getState().clearNotificationHistory();
    if (!throughRevision) return;
    void clearNotifications(throughRevision).catch(() => {
      if (!isActive(identity)) return;
      for (const item of removed) {
        if ((item.createdRevision || 0) > throughRevision) continue;
        removedIDs.current.delete(item.id);
        if (item.sourceKey) removedSourceKeys.current.delete(item.sourceKey);
      }
      void refresh(false);
    });
  }, [createEpoch, createUserID, isActive, refresh]);

  return { createNotification, markNotificationsRead, removeNotificationHistory, clearNotificationHistory, refresh };
}
