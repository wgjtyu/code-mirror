import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { Button, Group, Stack, Text } from "@mantine/core";
import { isValidPiSessionId } from "./api";
import { StandalonePage } from "./StandalonePage";
import { InboxSingleInteraction } from "./NavbarInbox";
import { useConsoleContext } from "./ConsoleContext";
import { inboxInteractionPath, inboxPath, isTrustedReturnTo, parseRoute, routeToPath } from "./routes";
import { InboxInteraction, inboxInteractionKeyForItem, interactionSessionId, resolveInboxOperability } from "./inboxPresentation";
import { useWebStore } from "./store";
import { interactionBusyKeyMatches } from "./interactionIdentity";

type TargetedRefreshStatus = "idle" | "loading" | "success" | "error";

function readReturnTo(location: ReturnType<typeof useLocation>): string | null {
  const state = (location.state as { returnTo?: unknown } | null);
  if (!isTrustedReturnTo(state?.returnTo)) return null;
  const route = parseRoute(new URL(state!.returnTo as string, window.location.origin).pathname);
  if (route?.name === "inboxInteraction") return null;
  return state!.returnTo as string;
}

function readReturnToState(location: ReturnType<typeof useLocation>): unknown {
  const state = (location.state as { returnToState?: unknown } | null);
  return state?.returnToState ?? undefined;
}

function gotoNextOrReturn(navigate: ReturnType<typeof useNavigate>, next: InboxInteraction | null, returnTo: string | null, returnToState: unknown) {
  if (next) {
    const path = inboxInteractionPath(next.item.deviceId, next.kind, next.item.id, next.item.projectPath, interactionSessionId(next));
    const state = {
      ...(returnTo ? { returnTo } : {}),
      ...(returnToState !== undefined && returnToState !== null ? { returnToState } : {}),
    };
    navigate(path, { state: Object.keys(state).length > 0 ? state : undefined, replace: true });
    return;
  }
  if (returnTo) {
    navigate(returnTo, { state: returnToState, replace: true });
    return;
  }
  const route = parseRoute(window.location.pathname);
  navigate(route && route.name === "inboxInteraction" ? inboxPath : routeToPath({ name: "inbox" }), { replace: true });
}

export function InboxInteractionPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { inboxProps, inboxPresentation, devices, projectResources, sessionResources, accessResourcesReady, refreshPiApprovals } = useConsoleContext();
  const { later } = inboxPresentation;
  const params = useParams();
  const deviceId = params.deviceId || "";
  const kind = params.kind === "pi-approval" ? params.kind : null;
  const interactionId = params.interactionId || "";
  const projectPath = new URLSearchParams(location.search).get("projectPath") || "";
  const interactionSessionID = (() => {
    const value = new URLSearchParams(location.search).get("sessionId") || "";
    return isValidPiSessionId(value) ? value : "";
  })();
  const routeKey = location.pathname + location.search;
  const refreshControllerRef = useRef<AbortController | null>(null);
  const refreshAttemptKeyRef = useRef<string | null>(null);
  const hadInteractionRef = useRef(false);
  const [targetedRefreshStatus, setTargetedRefreshStatus] = useState<TargetedRefreshStatus>("idle");

  const returnTo = useMemo(() => readReturnTo(location), [location]);
  const returnToState = useMemo(() => readReturnToState(location), [location]);
  const piApproval = useWebStore((state) => (kind === "pi-approval" ? state.pendingPiApprovals.find((entry) => entry.id === interactionId && entry.deviceId === deviceId && (!projectPath || entry.projectPath === projectPath) && (!interactionSessionID || entry.sessionId === interactionSessionID)) || null : null));
  const deferredInboxKeys = useWebStore((state) => state.deferredInboxKeys);
  const interaction: InboxInteraction | null = piApproval ? { kind: "pi-approval", item: piApproval } : null;
  const activeKey = interaction ? inboxInteractionKeyForItem(interaction) : null;

  useEffect(() => {
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    refreshAttemptKeyRef.current = null;
    hadInteractionRef.current = false;
    setTargetedRefreshStatus("idle");
    return () => refreshControllerRef.current?.abort();
  }, [routeKey]);

  useEffect(() => {
    if (!interaction) return;
    hadInteractionRef.current = true;
  }, [interaction, routeKey]);

  useEffect(() => {
    if (!inboxPresentation.hydrated || !accessResourcesReady || interaction || kind !== "pi-approval" || refreshAttemptKeyRef.current === routeKey) return;
    refreshAttemptKeyRef.current = routeKey;
    const controller = new AbortController();
    refreshControllerRef.current = controller;
    setTargetedRefreshStatus("loading");
    void refreshPiApprovals({ deviceId, sessionId: interactionSessionID || undefined, signal: controller.signal }).then((success) => {
      if (!controller.signal.aborted && refreshAttemptKeyRef.current === routeKey) setTargetedRefreshStatus(success ? "success" : "error");
    });
    return () => controller.abort();
  }, [accessResourcesReady, deviceId, interaction, inboxPresentation.hydrated, interactionSessionID, kind, refreshPiApprovals, routeKey]);

  const isStale = useMemo(() => {
    if (!inboxPresentation.hydrated || (kind === "pi-approval" && !interaction && targetedRefreshStatus !== "success" && targetedRefreshStatus !== "error")) return false;
    if (!kind || !interactionId || !deviceId) return true;
    if (!piApproval) return true;
    return Boolean(activeKey && deferredInboxKeys.includes(activeKey));
  }, [inboxPresentation.hydrated, targetedRefreshStatus, interaction, kind, interactionId, deviceId, piApproval, activeKey, deferredInboxKeys]);

  const isDeferred = Boolean(activeKey && deferredInboxKeys.includes(activeKey));
  const busy = Boolean(piApproval && inboxProps.approvingPiApprovalAction
    && (interactionBusyKeyMatches(inboxProps.approvingPiApprovalAction.interactionKey, "pi-approval", piApproval)
      || inboxProps.approvingPiApprovalAction.id === piApproval.id));

  function leaveAfterLater() {
    if (busy) return;
    const next = inboxPresentation.next[0] || null;
    if (activeKey) later(activeKey);
    if (next) {
      const state = {
        ...(returnTo ? { returnTo } : {}),
        ...(returnToState !== undefined && returnToState !== null ? { returnToState } : {}),
      };
      navigate(inboxInteractionPath(next.item.deviceId, next.kind, next.item.id, next.item.projectPath, interactionSessionId(next)), { state: Object.keys(state).length > 0 ? state : undefined, replace: true });
      return;
    }
    navigate(returnTo || inboxPath, { state: returnToState });
  }

  useEffect(() => {
    if (!inboxPresentation.hydrated || isDeferred || !hadInteractionRef.current) return;
    if (piApproval) return;
    gotoNextOrReturn(navigate, inboxPresentation.active, returnTo, returnToState);
  }, [inboxPresentation.hydrated, isDeferred, piApproval, inboxPresentation.active, returnTo, returnToState, navigate]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBeforeUnload = () => {
      if (!busy && !isStale && activeKey) later(activeKey);
    };
    const onPopState = () => {
      if (busy || !activeKey) return;
      const state = useWebStore.getState();
      const stillPending = state.pendingPiApprovals.some((item) => item.deviceId === deviceId && item.id === interactionId);
      if (stillPending && !state.deferredInboxKeys.includes(activeKey)) later(activeKey);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("popstate", onPopState);
    };
  }, [busy, isStale, activeKey, later, deviceId, interactionId]);

  const canOperate = accessResourcesReady && interaction
    ? resolveInboxOperability({
        selectedDeviceId: deviceId,
        itemDeviceId: interaction.item.deviceId,
        sessionID: interactionSessionId(interaction),
        projectPath: interaction.item.projectPath,
        devices,
        projectResources,
        sessionResources,
      }).canOperate
    : false;

  if (!inboxPresentation.hydrated || !accessResourcesReady || (kind === "pi-approval" && !interaction && targetedRefreshStatus === "loading")) {
    return <StandalonePage title="Inbox"><Text c="dimmed">Loading interaction...</Text></StandalonePage>;
  }

  if (kind === "pi-approval" && !interaction && targetedRefreshStatus === "error") {
    return <StandalonePage title="Inbox"><Stack gap="md"><Text fw={700}>Unable to load this request.</Text><Text size="sm" c="dimmed">The device could not be refreshed.</Text><Button onClick={() => { refreshAttemptKeyRef.current = null; setTargetedRefreshStatus("idle"); }}>Retry</Button></Stack></StandalonePage>;
  }

  if (isStale) {
    return (
      <StandalonePage title="Inbox">
        <Stack gap="md" className="inbox-interaction-stale" data-testid="inbox-interaction-stale">
          <Text fw={700}>This request is no longer pending.</Text>
          <Text size="sm" c="dimmed">It may have been answered elsewhere or is no longer available on this device.</Text>
          <Group gap="xs">
            <Button color="blue" onClick={() => navigate(inboxPath)}>Open Inbox</Button>
            {returnTo && <Button variant="light" color="blue" onClick={() => navigate(returnTo, { state: returnToState })}>Back to previous page</Button>}
          </Group>
        </Stack>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage title="Permission request" onBack={leaveAfterLater} backDisabled={busy} fill>
      <Stack gap="md" className="inbox-interaction-page" data-testid="inbox-interaction-page">
        <InboxSingleInteraction
          piApproval={piApproval}
          approvingPiApprovalAction={inboxProps.approvingPiApprovalAction}
          projectResources={inboxProps.projectResources}
          sessionProjectIndex={inboxProps.sessionProjectIndex}
          sessionTitles={inboxProps.sessionTitles}
          onRespondPiApproval={inboxProps.onRespondPiApproval}
          readOnly={!canOperate}
        />
        <Group gap="xs" className="inbox-interaction-page-actions" justify="space-between">
          <Button
            color="blue"
            variant="light"
            size="md"
            data-testid="inbox-interaction-later-button"
            onClick={leaveAfterLater}
            disabled={busy}
          >
            Later
          </Button>
          <Button
            color="blue"
            variant="subtle"
            size="md"
            onClick={() => {
              if (busy) return;
              if (activeKey) later(activeKey);
              navigate(inboxPath);
            }}
            disabled={busy}
          >
            Open Inbox
          </Button>
        </Group>
      </Stack>
    </StandalonePage>
  );
}
