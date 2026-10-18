import { type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import { notifications } from "@mantine/notifications";
import { type CreateCloudNotification, isValidPiSessionId, logFrontend, Session } from "./api";
import { NotificationTarget, PendingPermission, PendingPiApproval, PendingQuestion, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { getPiChatCursor } from "./piChatCache";

export type BrowserNotificationPermission = NotificationPermission | "unsupported";

export function useNotifications({
  notifiedPermissionIdsRef,
  notifiedQuestionIdsRef,
  resolveNotificationContext,
  resolveSessionTitle,
  openNotificationTarget,
  scrollMessagesToEnd,
  sessionsRef,
  isPushSubscriptionActive,
  createCloudNotification,
}: {
  notifiedPermissionIdsRef: RefObject<Set<string>>;
  notifiedQuestionIdsRef: RefObject<Set<string>>;
  resolveNotificationContext: (sessionID: string, explicitProjectPath?: string) => { projectName?: string; sessionName?: string };
  resolveSessionTitle: (sessionID: string) => string;
  openNotificationTarget?: (target: NotificationTarget) => void;
  scrollMessagesToEnd: () => void;
  sessionsRef: RefObject<Session[]>;
  isPushSubscriptionActive?: () => Promise<boolean>;
  createCloudNotification?: (notification: CreateCloudNotification, options?: { suppressPresent?: boolean }) => Promise<void>;
}) {
  const toastNotificationsEnabled = useWebStore((state) => state.toastNotificationsEnabled);
  const desktopNotificationsEnabled = useWebStore((state) => state.desktopNotificationsEnabled);
  const soundAlertsEnabled = useWebStore((state) => state.soundAlertsEnabled);
  const soundAlertVolume = useWebStore((state) => state.soundAlertVolume);
  const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermission>(() => (
    "Notification" in window ? window.Notification.permission : "unsupported"
  ));
  const notificationPermissionRef = useRef<BrowserNotificationPermission>(notificationPermission);
  const audioContextRef = useRef<AudioContext | null>(null);
  // Pi 完成通知可能同时从直连事件与 Cloud 历史到达。按来源键在页面内去重，
  // 保证同一完成只提示一次（ADR-0109）。
  const presentedPiCompletionKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    notificationPermissionRef.current = notificationPermission;
  }, [notificationPermission]);

  async function requestNotifications() {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      void logFrontend("warn", "browser notifications unsupported");
      return;
    }
    const permission = await window.Notification.requestPermission();
    setNotificationPermission(permission);
    void logFrontend("info", "browser notification permission requested", { permission });
  }

  function notifyTaskCompleted(sessionID: string) {
    const store = useWebStore.getState();
    const pendingTask = store.pendingTaskSessions[sessionID];
    const hasPendingTask = Boolean(pendingTask || store.pendingTaskSessionIds.includes(sessionID));
    const pageFocused = document.hasFocus();
    const notificationPermission = notificationPermissionRef.current;
    if (!pendingTask && !store.pendingTaskSessionIds.includes(sessionID)) {
      void logFrontend("info", "task notification skipped: session is not pending", {
        desktopNotificationsEnabled,
        hasPendingTask,
        notificationPermission,
        pageFocused,
        pendingTaskSessionIDs: store.pendingTaskSessionIds,
        sessionID,
        soundAlertsEnabled,
        toastNotificationsEnabled,
        visibilityState: document.visibilityState,
      });
      return;
    }
    store.removePendingTaskSession(sessionID);
    const title = pendingTask?.title || resolveSessionTitle(sessionID) || sessionsRef.current.find((session) => session.id === sessionID)?.title || `Session ${shortSessionID(sessionID)}`;
    const context = resolveNotificationContext(sessionID, pendingTask?.projectPath);
    store.markSessionIdleNotified(sessionID, { title, projectPath: pendingTask?.projectPath });
    // Pi 完成由 Web 直连事件驱动提示，并写入 Cloud 通知历史；Cloud 在用户
    // 在场时只存历史、不推送（ADR-0109）。OpenCode 仍由 Cloud 观察路径负责。
    if (isValidPiSessionId(sessionID)) {
      const deviceId = pendingTask?.deviceId || "";
      const cursor = deviceId && store.currentUserId
        ? getPiChatCursor(store.currentUserId, deviceId, sessionID)
        : undefined;
      // 有游标时使用与 Cloud Agent 上报完全相同的来源键，避免同一完成重复建行。
      const sourceKey = cursor
        ? notificationSourceKey("task:pi-notify", deviceId, sessionID, cursor.epoch, String(cursor.sequence))
        : notificationSourceKey("task:pi-notify", deviceId, sessionID, String(pendingTask?.createdAt || Date.now()));
      const payload: CreateCloudNotification = {
        sourceKey,
        kind: "success",
        title: piCompletionNotificationTitle(notificationSubject(context.projectName, context.sessionName || title)),
        message: "",
        color: "green",
        target: notificationTarget({ deviceId, projectPath: pendingTask?.projectPath, sessionID }),
      };
      void presentNotification({ ...payload, directDelivery: true });
      void createCloudNotification?.(payload, { suppressPresent: true });
    }
    void logFrontend("info", "task completion notification resolved", {
      desktopNotificationsEnabled,
      hasPendingTask,
      notificationPermission,
      pageFocused,
      pendingTaskAgeMs: pendingTask?.createdAt ? Date.now() - pendingTask.createdAt : undefined,
      pendingTaskProjectPath: pendingTask?.projectPath || "",
      pendingTaskSessionIDs: store.pendingTaskSessionIds,
      projectName: context.projectName || "",
      sessionID,
      soundAlertsEnabled,
      title,
      toastNotificationsEnabled,
      visibilityState: document.visibilityState,
    });
  }

function shortSessionID(sessionID: string) {
  if (!sessionID) return "unknown";
  return sessionID.length > 12 ? `${sessionID.slice(0, 8)}...${sessionID.slice(-4)}` : sessionID;
}

function notificationSubject(projectName?: string, sessionName?: string) {
  const parts = [projectName, sessionName].map((part) => part?.trim()).filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : "Session";
}

// piCompletionNotificationTitle 生成与 Cloud 完成通知一致的标题。Cloud 历史
// 条目稍后仍会使用最新会话名重新拼装展示文本。
function piCompletionNotificationTitle(subject: string) {
  const suffix = " is idle";
  const normalized = subject.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim() || "Session";
  const encoder = new TextEncoder();
  const subjectBudget = 200 - encoder.encode(suffix).byteLength;
  let bounded = "";
  let boundedBytes = 0;
  for (const character of normalized) {
    const characterBytes = encoder.encode(character).byteLength;
    if (boundedBytes + characterBytes > subjectBudget) break;
    bounded += character;
    boundedBytes += characterBytes;
  }
  return `${bounded.trimEnd() || "Session"}${suffix}`;
}

  function notifyPermissionRequested(permission: PendingPermission) {
    const key = interactionCompositeKeyForItem("permission", permission);
    if (notifiedPermissionIdsRef.current.has(key)) return;
    notifiedPermissionIdsRef.current.add(key);
    const title = permission.title || permission.type || "Permission requested";
    const context = resolveNotificationContext(permission.sessionID, permission.projectPath);
    const message = `${notificationSubject(context.projectName, context.sessionName)}: ${title} needs approval.`;
    const target = notificationTarget({ deviceId: permission.deviceId, projectPath: permission.projectPath, sessionID: permission.sessionID, messageID: permission.messageID });
    // 本地立即提示；同时写入 Cloud 通知历史，以触发 ServerChan³ 手机推送（ADR-0082）。
    // Cloud 按 sourceKey 去重，多页面同时打开不会重复推送。
    const payload: CreateCloudNotification = { sourceKey: sourceKey(key), kind: "warning", title: "opencode needs approval", message, color: "orange", target };
    presentNotification(payload);
    void createCloudNotification?.(payload, { suppressPresent: true });
  }

  function notifyPiApprovalRequested(approval: PendingPiApproval) {
    const key = interactionCompositeKeyForItem("pi-approval", approval);
    if (notifiedPermissionIdsRef.current.has(key)) return;
    notifiedPermissionIdsRef.current.add(key);
    const context = resolveNotificationContext(approval.sessionId, approval.projectPath);
    const message = `${notificationSubject(context.projectName, context.sessionName)}: Pi needs tool approval.`;
    const target = notificationTarget({ deviceId: approval.deviceId, projectPath: approval.projectPath, sessionID: approval.sessionId });
    // 本地立即提示；同时写入 Cloud 通知历史，以触发 ServerChan³ 手机推送（ADR-0082）。
    const payload: CreateCloudNotification = { sourceKey: sourceKey(key), kind: "warning", title: "Pi needs approval", message, color: "orange", target };
    presentNotification(payload);
    void createCloudNotification?.(payload, { suppressPresent: true });
  }

  function notifyQuestionRequested(question: PendingQuestion) {
    const key = interactionCompositeKeyForItem("question", question);
    if (notifiedQuestionIdsRef.current.has(key)) return;
    notifiedQuestionIdsRef.current.add(key);
    const title = question.questions[0]?.header || "Question requested";
    const context = resolveNotificationContext(question.sessionID, question.projectPath);
    const message = `${notificationSubject(context.projectName, context.sessionName)}: ${title} needs your input.`;
    const target = notificationTarget({ deviceId: question.deviceId, projectPath: question.projectPath, sessionID: question.sessionID, messageID: question.tool?.messageID });
    // 本地立即提示；同时写入 Cloud 通知历史，以触发 ServerChan³ 手机推送（ADR-0082）。
    const payload: CreateCloudNotification = { sourceKey: sourceKey(key), kind: "warning", title: "opencode needs input", message, color: "orange", target };
    presentNotification(payload);
    void createCloudNotification?.(payload, { suppressPresent: true });
  }

  function playAlertSound(kind: "done" | "input") {
    if (!soundAlertsEnabled) {
      void logFrontend("info", "alert sound skipped: disabled by user", { kind });
      return;
    }
    if (soundAlertVolume <= 0) {
      void logFrontend("info", "alert sound skipped: volume muted", { kind });
      return;
    }
    const context = ensureAudioContext();
    if (!context) {
      void logFrontend("warn", "alert sound skipped: web audio unsupported");
      return;
    }
    const play = () => {
      try {
        const now = context.currentTime;
        const frequencies = kind === "done" ? [660, 880] : [880, 660];
        const peakGain = 0.28 * Math.min(1, Math.max(0, soundAlertVolume));
        frequencies.forEach((frequency, index) => {
          const start = now + index * 0.12;
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          oscillator.type = "sine";
          oscillator.frequency.setValueAtTime(frequency, start);
          gain.gain.setValueAtTime(0.0001, start);
          gain.gain.exponentialRampToValueAtTime(peakGain, start + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.11);
          oscillator.connect(gain);
          gain.connect(context.destination);
          oscillator.start(start);
          oscillator.stop(start + 0.12);
        });
        void logFrontend("info", "alert sound played", { kind, volume: soundAlertVolume });
      } catch (err) {
        void logFrontend("warn", "alert sound skipped: playback failed", { kind, error: errorMessage(err) });
      }
    };
    if (context.state === "suspended") {
      context.resume().then(play).catch((err) => {
        void logFrontend("warn", "alert sound skipped: resume failed", { kind, error: errorMessage(err) });
      });
      return;
    }
    play();
  }

  function ensureAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioContextRef.current) audioContextRef.current = new AudioContextClass();
    return audioContextRef.current;
  }

  function showToast({ title, message, color, target }: { title: string; message: string; color: string; target?: NotificationTarget }) {
    notifications.show({
      title,
      message,
      color,
      onClick: target && openNotificationTarget ? () => openNotificationTarget(target) : undefined,
      style: target && openNotificationTarget ? { cursor: "pointer" } : undefined,
      closeButtonProps: {
        className: "toast-notification-close",
        "aria-label": "Close notification",
        onClick: (event: MouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
        },
      },
    });
  }

  type NativeTaskNotificationOptions = NotificationOptions & { tag?: string; renotify?: boolean };

  function showNativeNotification(item: { title: string; message: string; target?: NotificationTarget }, options: NativeTaskNotificationOptions) {
    const notification = new window.Notification(item.title, { body: item.message, ...options });
    notification.onclick = () => { window.focus(); if (item.target && openNotificationTarget) openNotificationTarget(item.target); else scrollMessagesToEnd(); notification.close(); };
  }

  async function presentNotification(item: { title: string; message: string; color?: string; target?: NotificationTarget; kind?: string; sourceKey?: string; suppressNative?: boolean; directDelivery?: boolean }) {
    if (!rememberPiCompletionPresentation(item.sourceKey, presentedPiCompletionKeysRef.current)) return;
    const target = item.target;
    if (toastNotificationsEnabled) showToast({ title: item.title, message: item.message, color: item.color || "blue", target });
    if (item.sourceKey?.startsWith("share:") || item.sourceKey?.startsWith("restart:")) return;
    playAlertSound(item.kind === "success" ? "done" : "input");
    if (!desktopNotificationsEnabled || document.hasFocus() || notificationPermissionRef.current !== "granted" || !("Notification" in window)) return;
    if (item.suppressNative) return;
    // ADR-0039/ADR-0083: when an active push subscription exists the service
    // worker is the sole native producer for Cloud task and interaction
    // notifications. Query the actual PushManager state (not the async hook
    // status) so the page does not also surface the same event during startup
    // reconciliation.
    // Pi 完成通知在用户在场时不会入队 Web Push（ADR-0109），因此无论提示
    // 来自直连事件还是 Cloud 历史，都允许页面自己显示原生通知。
    const directPiCompletion = item.sourceKey?.startsWith("task:pi-notify:") ?? false;
    const cloudPushHandled = !item.directDelivery && !directPiCompletion && !!item.sourceKey
      && (item.sourceKey.startsWith("task:") || item.sourceKey.startsWith("opencode:") || item.sourceKey.startsWith("pi:"));
    if (cloudPushHandled) {
      const pushActive = isPushSubscriptionActive ? await isPushSubscriptionActive() : false;
      if (pushActive) return;
      showNativeNotification(item, { tag: item.sourceKey, renotify: false });
      return;
    }
    showNativeNotification(item, {});
  }

  return {
    notificationPermission,
    notifyPermissionRequested,
    notifyPiApprovalRequested,
    notifyQuestionRequested,
    notifyTaskCompleted,
    playAlertSound,
    presentNotification,
    requestNotifications,
  };
}

// Pi 完成提示按来源键在页面内去重，限制集合大小，避免长时间运行无限增长。
const PI_COMPLETION_PRESENTATION_LIMIT = 256;

function rememberPiCompletionPresentation(sourceKey: string | undefined, presented: Set<string>): boolean {
  if (!sourceKey?.startsWith("task:pi-notify:")) return true;
  if (presented.has(sourceKey)) return false;
  presented.add(sourceKey);
  if (presented.size > PI_COMPLETION_PRESENTATION_LIMIT) {
    const oldest = presented.values().next().value;
    if (oldest) presented.delete(oldest);
  }
  return true;
}

export function notificationSourceKey(...parts: Array<string | undefined>) {
  const raw = parts.filter(Boolean).join(":");
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(raw)) return raw;
  const normalized = raw.replace(/[^A-Za-z0-9._:-]/g, "_");
  const suffix = `-${stableSourceKeyHash(raw)}`;
  return `${normalized.slice(0, 128 - suffix.length)}${suffix}`;
}

function sourceKey(...parts: Array<string | undefined>) {
  return notificationSourceKey(...parts);
}

function stableSourceKeyHash(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, "0");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

function notificationTarget(target: NotificationTarget): NotificationTarget | undefined {
  return Object.values(target).some(Boolean) ? target : undefined;
}
