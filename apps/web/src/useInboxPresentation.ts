import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWebStore, PendingPermission, PendingPiApproval, PendingQuestion } from "./store";
import { AccessRole } from "./accessRoles";
import { Device, ProjectResource, SessionResource } from "./api";
import { InboxInteraction, InboxInteractionKind, inboxInteractionKey, inboxInteractionKeyForItem, interactionProjectPath, interactionSessionId, queueInteractions, resolveInboxOperability, sortInboxInteractions } from "./inboxPresentation";

export type InboxPresentationDecision = { active: InboxInteraction | null; next: InboxInteraction[]; activeKey: string | null };

export function useInboxPresentation({ selectedDeviceId, selectedRole, devices = [], projectResources = [], sessionResources = [], accessResourcesReady = false }: { selectedDeviceId: string; selectedRole?: AccessRole; devices?: readonly Device[]; projectResources?: readonly ProjectResource[]; sessionResources?: readonly SessionResource[]; accessResourcesReady?: boolean }) {
  const pendingPermissions = useWebStore((state) => state.pendingPermissions);
  const pendingPiApprovals = useWebStore((state) => state.pendingPiApprovals);
  const pendingQuestions = useWebStore((state) => state.pendingQuestions);
  const deferredKeys = useWebStore((state) => state.deferredInboxKeys);
  const markDeferred = useWebStore((state) => state.markInboxInteractionDeferred);
  const [hydrated, setHydrated] = useState(() => useWebStore.persist.hasHydrated());
  const [, setRevision] = useState(0);
  const discoveredRef = useRef<string[]>([]);
  const activeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (hydrated) return;
    const unsubscribe = useWebStore.persist.onFinishHydration(() => setHydrated(true));
    if (useWebStore.persist.hasHydrated()) setHydrated(true);
    return unsubscribe;
  }, [hydrated]);

  const discover = useCallback((kind: InboxInteractionKind, item: PendingPermission | PendingPiApproval | PendingQuestion) => {
    if (!hydrated || item.deviceId !== selectedDeviceId) return;
    const key = inboxInteractionKey(kind, item.deviceId, item.id);
    if (!discoveredRef.current.includes(key)) {
      discoveredRef.current = [...discoveredRef.current, key];
      setRevision((value) => value + 1);
    }
  }, [hydrated, selectedDeviceId]);

  const lookup = useMemo(() => {
    const items: InboxInteraction[] = [
      ...pendingPermissions.map((item) => ({ kind: "permission" as const, item })),
      ...pendingPiApprovals.map((item) => ({ kind: "pi-approval" as const, item })),
      ...pendingQuestions.map((item) => ({ kind: "question" as const, item })),
    ];
    return new Map(items.map((item) => [inboxInteractionKeyForItem(item), item]));
  }, [pendingPermissions, pendingPiApprovals, pendingQuestions]);

  const decision = useMemo<InboxPresentationDecision>(() => {
    if (!hydrated || !accessResourcesReady) return { active: null, next: [], activeKey: null };
    const deferred = new Set(deferredKeys);
    const candidates = discoveredRef.current.map((key) => lookup.get(key)).filter((item): item is InboxInteraction => Boolean(item)).filter((item) => {
      if (deferred.has(inboxInteractionKeyForItem(item))) return false;
      const capability = resolveInboxOperability({ selectedDeviceId, itemDeviceId: item.item.deviceId, sessionID: interactionSessionId(item), projectPath: interactionProjectPath(item), devices, projectResources, sessionResources, role: selectedRole });
      return capability.isCurrentDevice && capability.canOperate;
    });
    const sorted = sortInboxInteractions(candidates).map((interaction) => ({ interaction, key: inboxInteractionKeyForItem(interaction) }));
    const queued = queueInteractions(sorted, deferred, activeKeyRef.current);
    const active = queued.active?.interaction || null;
    return { active, next: queued.queue.map((entry) => entry.interaction), activeKey: queued.active ? queued.active.key : null };
  }, [accessResourcesReady, deferredKeys, devices, hydrated, lookup, projectResources, selectedDeviceId, selectedRole, sessionResources]);

  useEffect(() => {
    if (!hydrated) return;
    const pendingKeys = new Set(lookup.keys());
    const staleDeferred = deferredKeys.filter((key) => !pendingKeys.has(key));
    if (staleDeferred.length) useWebStore.setState((state) => ({ deferredInboxKeys: state.deferredInboxKeys.filter((key) => pendingKeys.has(key)) }));
  }, [deferredKeys, hydrated, lookup]);

  useEffect(() => {
    activeKeyRef.current = decision.activeKey;
  }, [decision.activeKey]);

  const later = useCallback((key: string) => {
    if (!key) return;
    markDeferred(key);
    discoveredRef.current = discoveredRef.current.filter((candidate) => candidate !== key);
    if (activeKeyRef.current === key) activeKeyRef.current = null;
  }, [markDeferred]);

  return { ...decision, hydrated, discover, later, laterInteraction: (item: InboxInteraction) => later(inboxInteractionKeyForItem(item)) };
}
