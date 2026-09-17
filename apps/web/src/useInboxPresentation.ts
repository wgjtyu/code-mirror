import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWebStore, PendingPermission, PendingPiApproval, PendingQuestion } from "./store";
import { AccessRole } from "./accessRoles";
import { Device, ProjectResource, SessionResource } from "./api";
import { InboxInteraction, InboxInteractionKind, inboxInteractionKeyForItem, interactionProjectPath, interactionSessionId, queueInteractions, resolveInboxOperability, sortInboxInteractions } from "./inboxPresentation";
import { logPiApprovalDiagnostic } from "./piApprovalDiagnostics";

export type InboxPresentationDecision = { active: InboxInteraction | null; next: InboxInteraction[]; activeKey: string | null };

export function useInboxPresentation({ selectedDeviceId, selectedRole, devices = [], projectResources = [], sessionResources = [], accessResourcesReady = false }: { selectedDeviceId: string; selectedRole?: AccessRole; devices?: readonly Device[]; projectResources?: readonly ProjectResource[]; sessionResources?: readonly SessionResource[]; accessResourcesReady?: boolean }) {
  const pendingPermissions = useWebStore((state) => state.pendingPermissions);
  const pendingPiApprovals = useWebStore((state) => state.pendingPiApprovals);
  const pendingQuestions = useWebStore((state) => state.pendingQuestions);
  const deferredKeys = useWebStore((state) => state.deferredInboxKeys);
  const markDeferred = useWebStore((state) => state.markInboxInteractionDeferred);
  const [hydrated, setHydrated] = useState(() => useWebStore.persist.hasHydrated());
  const [revision, setRevision] = useState(0);
  const discoveredRef = useRef<string[]>([]);
  const discoveredPiApprovalsRef = useRef<Map<string, PendingPiApproval>>(new Map());
  const diagnosticStatesRef = useRef<Map<string, string>>(new Map());
  const activeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (hydrated) return;
    const unsubscribe = useWebStore.persist.onFinishHydration(() => setHydrated(true));
    if (useWebStore.persist.hasHydrated()) setHydrated(true);
    return unsubscribe;
  }, [hydrated]);

  const discover = useCallback((kind: InboxInteractionKind, item: PendingPermission | PendingPiApproval | PendingQuestion) => {
    const key = inboxInteractionKeyForItem({ kind, item } as InboxInteraction);
    const duplicate = discoveredRef.current.includes(key);
    if (kind === "pi-approval") {
      const approval = item as PendingPiApproval;
      discoveredPiApprovalsRef.current.set(key, approval);
      logPiApprovalDiagnostic("discovery_callback", {
        approvalId: approval.id,
        deviceId: approval.deviceId,
        duplicate,
        sessionId: approval.sessionId,
      });
    }
    if (!duplicate) {
      discoveredRef.current = [...discoveredRef.current, key];
      setRevision((value) => value + 1);
    }
  }, []);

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
      const capability = resolveInboxOperability({ selectedDeviceId, itemDeviceId: item.item.deviceId, sessionID: interactionSessionId(item), projectPath: interactionProjectPath(item), devices, projectResources, sessionResources, role: selectedRole, requiresProjectPath: item.kind !== "pi-approval" });
      return capability.canOperate;
    });
    const sorted = sortInboxInteractions(candidates).map((interaction) => ({ interaction, key: inboxInteractionKeyForItem(interaction) }));
    const queued = queueInteractions(sorted, deferred, activeKeyRef.current);
    const active = queued.active?.interaction || null;
    return { active, next: queued.queue.map((entry) => entry.interaction), activeKey: queued.active ? queued.active.key : null };
  }, [accessResourcesReady, deferredKeys, devices, hydrated, lookup, projectResources, selectedDeviceId, selectedRole, sessionResources]);

  useEffect(() => {
    activeKeyRef.current = decision.activeKey;
  }, [decision.activeKey]);

  useEffect(() => {
    const deferred = new Set(deferredKeys);
    for (const [key, approval] of discoveredPiApprovalsRef.current) {
      const item = lookup.get(key);
      let outcome = "queued";
      let role: AccessRole | undefined;
      let deviceKnown = devices.some((device) => device.id === approval.deviceId);
      if (!hydrated) outcome = "blocked_not_hydrated";
      else if (!accessResourcesReady) outcome = "blocked_access_resources_not_ready";
      else if (!item) outcome = "missing_from_pending_store";
      else if (deferred.has(key)) outcome = "deferred";
      else {
        const capability = resolveInboxOperability({
          selectedDeviceId,
          itemDeviceId: approval.deviceId,
          sessionID: approval.sessionId,
          projectPath: approval.projectPath,
          devices,
          projectResources,
          sessionResources,
          role: selectedRole,
          requiresProjectPath: false,
        });
        role = capability.role;
        deviceKnown = devices.some((device) => device.id === approval.deviceId);
        if (!capability.canOperate) outcome = deviceKnown ? "blocked_role" : "blocked_device_unknown";
        else if (decision.activeKey === key) outcome = "active";
      }
      const diagnosticState = JSON.stringify({ outcome, role, deviceKnown, activeKey: decision.activeKey });
      if (diagnosticStatesRef.current.get(key) === diagnosticState) continue;
      diagnosticStatesRef.current.set(key, diagnosticState);
      logPiApprovalDiagnostic("presentation_evaluated", {
        approvalId: approval.id,
        deviceId: approval.deviceId,
        deviceKnown,
        outcome,
        role,
        selectedDeviceId,
        sessionId: approval.sessionId,
      }, outcome.startsWith("blocked_") ? "warn" : "info");
    }
  }, [accessResourcesReady, decision.activeKey, deferredKeys, devices, hydrated, lookup, projectResources, revision, selectedDeviceId, selectedRole, sessionResources]);

  const later = useCallback((key: string) => {
    if (!key) return;
    markDeferred(key);
    discoveredRef.current = discoveredRef.current.filter((candidate) => candidate !== key);
    if (activeKeyRef.current === key) activeKeyRef.current = null;
  }, [markDeferred]);

  return { ...decision, hydrated, discover, later, laterInteraction: (item: InboxInteraction) => later(inboxInteractionKeyForItem(item)) };
}
