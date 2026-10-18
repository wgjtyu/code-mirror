import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { Button, Group, Stack, Text } from "@mantine/core";
import { isValidPiSessionId } from "./api";
import { StandalonePage } from "./StandalonePage";
import { InboxSingleInteraction } from "./NavbarInbox";
import { useConsoleContext } from "./ConsoleContext";
import { inboxInteractionPath, isTrustedReturnTo, parseRoute, routeToPath } from "./routes";
import { InboxInteraction, inboxInteractionKeyForItem, interactionProjectPath, interactionSessionId, resolveInboxOperability } from "./inboxPresentation";
import { useWebStore } from "./store";
import { inboxPath } from "./routes";
import { interactionBusyKeyMatches } from "./interactionIdentity";

function readReturnTo(location: ReturnType<typeof useLocation>): string | null {
  const state = (location.state as { returnTo?: unknown } | null);
  if (!isTrustedReturnTo(state?.returnTo)) return null;
  const route = parseRoute(new URL(state!.returnTo as string, window.location.origin).pathname);
  if (route?.name === "inboxInteraction") return null;
  return state!.returnTo as string;
}

// readReturnToState 取出中断页面的 history state，返回时原样带回，恢复该页
// 自己的返回链（例如从 Recent 进入聊天后被打断）。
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
    // 回到中断页面时恢复它自己的 state，而不是嵌套的 returnTo。
    navigate(returnTo, { state: returnToState, replace: true });
    return;
  }
  const route = parseRoute(window.location.pathname);
  if (route && route.name === "inboxInteraction") {
    navigate(inboxPath, { replace: true });
  } else {
    navigate(routeToPath({ name: "inbox" }), { replace: true });
  }
}

export function InboxInteractionPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { inboxProps, inboxPresentation, devices, projectResources, sessionResources, accessResourcesReady, refreshPendingPermissions, refreshPendingQuestions, refreshPiApprovals } = useConsoleContext();
  const { later } = inboxPresentation;
  const params = useParams();
  const deviceId = params.deviceId || "";
  const kind = params.kind === "permission" || params.kind === "pi-approval" || params.kind === "question" ? params.kind : null;
  const interactionId = params.interactionId || "";
  const projectPath = useMemo(() => {
    const value = new URLSearchParams(location.search).get("projectPath");
    return value?.trim() || "";
  }, [location.search]);
  const interactionSessionID = useMemo(() => {
    const value = new URLSearchParams(location.search).get("sessionId");
    if (!value) return "";
    return kind === "pi-approval" ? (isValidPiSessionId(value) ? value : "") : value.trim();
  }, [kind, location.search]);
  const routeKey = `${deviceId}:${kind || ""}:${interactionId}:${projectPath}:${interactionSessionID}`;
  const refreshControllerRef = useRef<AbortController | null>(null);
  const refreshAttemptKeyRef = useRef<string | null>(null);
  const hadInteractionRef = useRef(false);
  const lastActiveKeyRef = useRef<string | null>(null);
  const [targetedRefreshStatus, setTargetedRefreshStatus] = useState<"idle" | "loading" | "success" | "error">("idle");

  const returnTo = useMemo(() => readReturnTo(location), [location]);
  const returnToState = useMemo(() => readReturnToState(location), [location]);

  const permission = useWebStore((state) => (kind === "permission" ? state.pendingPermissions.find((entry) => entry.id === interactionId && entry.deviceId === deviceId && (!projectPath || entry.projectPath === projectPath) && (!interactionSessionID || entry.sessionID === interactionSessionID)) || null : null));
  const question = useWebStore((state) => (kind === "question" ? state.pendingQuestions.find((entry) => entry.id === interactionId && entry.deviceId === deviceId && (!projectPath || entry.projectPath === projectPath) && (!interactionSessionID || entry.sessionID === interactionSessionID)) || null : null));
  const piApproval = useWebStore((state) => (kind === "pi-approval" ? state.pendingPiApprovals.find((entry) => entry.id === interactionId && entry.deviceId === deviceId && (!projectPath || entry.projectPath === projectPath) && (!interactionSessionID || entry.sessionId === interactionSessionID)) || null : null));
  const deferredInboxKeys = useWebStore((state) => state.deferredInboxKeys);

  const interaction: InboxInteraction | null = useMemo(() => {
    if (question) return { kind: "question", item: question };
    if (permission) return { kind: "permission", item: permission };
    if (piApproval) return { kind: "pi-approval", item: piApproval };
    return null;
  }, [question, permission, piApproval]);

  const activeKey = useMemo(() => {
    if (!interaction) return null;
    return inboxInteractionKeyForItem(interaction);
  }, [interaction]);

  useEffect(() => {
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    refreshAttemptKeyRef.current = null;
    hadInteractionRef.current = false;
    lastActiveKeyRef.current = null;
    setTargetedRefreshStatus("idle");
    return () => refreshControllerRef.current?.abort();
  }, [routeKey]);

  useEffect(() => {
    if (!interaction || !activeKey) return;
    hadInteractionRef.current = true;
    lastActiveKeyRef.current = activeKey;
  }, [interaction, activeKey, routeKey]);

  useEffect(() => {
    if (!inboxPresentation.hydrated || !accessResourcesReady || interaction || (!projectPath && kind !== "pi-approval") || !kind || refreshAttemptKeyRef.current === routeKey) return;
    refreshAttemptKeyRef.current = routeKey;
    const controller = new AbortController();
    refreshControllerRef.current = controller;
    setTargetedRefreshStatus("loading");
    const refresh = kind === "permission"
      ? refreshPendingPermissions({ deviceId, projectPath, reason: "inbox-direct-route", signal: controller.signal })
      : kind === "pi-approval"
        ? refreshPiApprovals({ deviceId, sessionId: interactionSessionID || undefined, signal: controller.signal })
        : refreshPendingQuestions("inbox-direct-route", { deviceId, projectPath, signal: controller.signal });
    void refresh.then((success) => {
      if (!controller.signal.aborted && refreshAttemptKeyRef.current === routeKey) setTargetedRefreshStatus(success ? "success" : "error");
    });
    return () => controller.abort();
  }, [accessResourcesReady, deviceId, interaction, inboxPresentation.hydrated, interactionSessionID, kind, projectPath, refreshPendingPermissions, refreshPendingQuestions, refreshPiApprovals, routeKey]);

  const canOperate = accessResourcesReady && interaction ? resolveInboxOperability({ selectedDeviceId: deviceId, itemDeviceId: interaction.item.deviceId, sessionID: interactionSessionId(interaction), projectPath: interactionProjectPath(interaction), devices, projectResources, sessionResources, requiresProjectPath: interaction.kind !== "pi-approval" }).canOperate : false;

  const isStale = useMemo(() => {
    if (!inboxPresentation.hydrated || ((projectPath || kind === "pi-approval") && !interaction && targetedRefreshStatus !== "success" && targetedRefreshStatus !== "error")) return false;
    if (!kind || !interactionId || !deviceId) return true;
    if (kind === "permission" && !permission) return true;
    if (kind === "pi-approval" && !piApproval) return true;
    if (kind === "question" && !question) return true;
    if (activeKey && deferredInboxKeys.includes(activeKey)) return true;
    return false;
  }, [inboxPresentation.hydrated, projectPath, targetedRefreshStatus, interaction, kind, interactionId, deviceId, permission, piApproval, question, activeKey, deferredInboxKeys]);

  const isDeferred = Boolean(activeKey && deferredInboxKeys.includes(activeKey));
  const busy = Boolean(
    (question && interactionBusyKeyMatches(inboxProps.answeringQuestionId, "question", question)) ||
    (permission && interactionBusyKeyMatches(inboxProps.approvingPermissionAction?.interactionKey || inboxProps.approvingPermissionAction?.id, "permission", permission)) ||
    (piApproval && interactionBusyKeyMatches(inboxProps.approvingPiApprovalAction?.interactionKey || inboxProps.approvingPiApprovalAction?.id, "pi-approval", piApproval)),
  );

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
    if (!inboxPresentation.hydrated || isDeferred || !lastActiveKeyRef.current) return;
    const stillPending = (kind === "permission" && permission) || (kind === "pi-approval" && piApproval) || (kind === "question" && question);
    if (stillPending || !hadInteractionRef.current) return;
    gotoNextOrReturn(navigate, inboxPresentation.active, returnTo, returnToState);
  }, [inboxPresentation.hydrated, isDeferred, kind, permission, piApproval, question, inboxPresentation.active, returnTo, returnToState, navigate]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onBeforeUnload = () => {
      if (!busy && !isStale && activeKey) later(activeKey);
    };
    const onPopState = () => {
      if (busy || !activeKey) return;
      const state = useWebStore.getState();
      const stillPending = kind === "permission"
        ? state.pendingPermissions.some((item) => item.deviceId === deviceId && item.id === interactionId)
        : kind === "pi-approval"
          ? state.pendingPiApprovals.some((item) => item.deviceId === deviceId && item.id === interactionId)
          : state.pendingQuestions.some((item) => item.deviceId === deviceId && item.id === interactionId);
      if (stillPending && !state.deferredInboxKeys.includes(activeKey)) later(activeKey);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("popstate", onPopState);
    };
  }, [busy, isStale, activeKey, later, kind, deviceId, interactionId]);

  function back() {
    leaveAfterLater();
  }

  if (!inboxPresentation.hydrated || !accessResourcesReady || ((projectPath || kind === "pi-approval") && !interaction && targetedRefreshStatus === "loading")) {
    return <StandalonePage title="Inbox"><Text c="dimmed">Loading interaction...</Text></StandalonePage>;
  }

  if ((projectPath || kind === "pi-approval") && !interaction && targetedRefreshStatus === "error") {
    return <StandalonePage title="Inbox"><Stack gap="md"><Text fw={700}>Unable to load this request.</Text><Text size="sm" c="dimmed">The device or project could not be refreshed.</Text><Button onClick={() => { refreshAttemptKeyRef.current = null; setTargetedRefreshStatus("idle"); }}>Retry</Button></Stack></StandalonePage>;
  }

  if (isStale) {
    return (
      <StandalonePage title="Inbox">
        <Stack gap="md" className="inbox-interaction-stale" data-testid="inbox-interaction-stale">
          <Text fw={700}>This request is no longer pending.</Text>
          <Text size="sm" c="dimmed">It may have been answered elsewhere or is no longer available on this device.</Text>
          <Group gap="xs">
            <Button color="blue" onClick={() => navigate(inboxPath)}>Open Inbox</Button>
            {returnTo && (
              <Button variant="light" color="blue" onClick={() => navigate(returnTo, { state: returnToState })}>
                Back to previous page
              </Button>
            )}
          </Group>
        </Stack>
      </StandalonePage>
    );
  }

  return (
    <StandalonePage title={kind === "question" ? "Input needed" : "Permission request"} onBack={back} backDisabled={busy}>
      <Stack gap="md" className="inbox-interaction-page" data-testid="inbox-interaction-page">
        <InboxSingleInteraction
          question={question}
          permission={permission}
          piApproval={piApproval}
          answeringQuestionId={inboxProps.answeringQuestionId}
          approvingPermissionAction={inboxProps.approvingPermissionAction}
          approvingPiApprovalAction={inboxProps.approvingPiApprovalAction}
          projectResources={inboxProps.projectResources}
          opencodeProjects={inboxProps.opencodeProjects}
          sessionProjectIndex={inboxProps.sessionProjectIndex}
          sessionTitles={inboxProps.sessionTitles}
          onRespondQuestion={inboxProps.onRespondQuestion}
          onRejectQuestion={inboxProps.onRejectQuestion}
          onRespondPermission={inboxProps.onRespondPermission}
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
