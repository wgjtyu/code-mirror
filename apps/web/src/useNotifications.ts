import { type MouseEvent, type RefObject, useEffect, useRef, useState } from "react";
import { notifications } from "@mantine/notifications";
import { logFrontend, Session } from "./api";
import { NotificationTarget, PendingPermission, PendingQuestion, useWebStore } from "./store";

export type BrowserNotificationPermission = NotificationPermission | "unsupported";

export function useNotifications({
  notifiedPermissionIdsRef,
  notifiedQuestionIdsRef,
  resolveNotificationContext,
  resolveSessionTitle,
  openNotificationTarget,
  scrollMessagesToEnd,
  sessionsRef,
}: {
  notifiedPermissionIdsRef: RefObject<Set<string>>;
  notifiedQuestionIdsRef: RefObject<Set<string>>;
  resolveNotificationContext: (sessionID: string, explicitProjectPath?: string) => { projectName?: string; sessionName?: string };
  resolveSessionTitle: (sessionID: string) => string;
  openNotificationTarget?: (target: NotificationTarget) => void;
  scrollMessagesToEnd: () => void;
  sessionsRef: RefObject<Session[]>;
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
    const resolvedTitle = resolveSessionTitle(sessionID);
    const sessionRefTitle = sessionsRef.current.find((session) => session.id === sessionID)?.title || "";
    const fallbackTitle = `Session ${shortSessionID(sessionID)}`;
    const title = pendingTask?.title || resolvedTitle || sessionRefTitle || fallbackTitle;
    const titleSource = pendingTask?.title ? "pendingTask" : resolvedTitle ? "resolver" : sessionRefTitle ? "sessionsRef" : "fallback";
    const context = resolveNotificationContext(sessionID, pendingTask?.projectPath);
    const notificationTitle = `${notificationSubject(context.projectName, title)} is idle`;
    const target = notificationTarget({ sessionID, projectPath: pendingTask?.projectPath });
    store.markSessionIdleNotified(sessionID, { title, projectPath: pendingTask?.projectPath });
    store.addNotificationHistory({ title: notificationTitle, message: "", color: "green", target });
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
      titleSource,
      toastNotificationsEnabled,
      visibilityState: document.visibilityState,
    });
    if (toastNotificationsEnabled) {
      showToast({ title: notificationTitle, message: "", color: "green", target });
    }
    playAlertSound("done");
    if (!desktopNotificationsEnabled) {
      void logFrontend("info", "desktop notification skipped: disabled by user", { notificationPermission, pageFocused, sessionID, visibilityState: document.visibilityState });
      return;
    }
    if (pageFocused) {
      void logFrontend("info", "desktop notification skipped: page focused", { sessionID, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    if (notificationPermission !== "granted") {
      void logFrontend("info", "desktop notification skipped: permission not granted", { sessionID, permission: notificationPermission, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    if (!("Notification" in window)) {
      void logFrontend("warn", "desktop notification skipped: unsupported", { sessionID, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    const notification = new window.Notification(notificationTitle);
    void logFrontend("info", "desktop notification shown", { sessionID, visibilityState: document.visibilityState, pageFocused });
    notification.onclick = () => {
      window.focus();
      if (target && openNotificationTarget) openNotificationTarget(target);
      else scrollMessagesToEnd();
      notification.close();
    };
  }

function shortSessionID(sessionID: string) {
  if (!sessionID) return "unknown";
  return sessionID.length > 12 ? `${sessionID.slice(0, 8)}...${sessionID.slice(-4)}` : sessionID;
}

function notificationSubject(projectName?: string, sessionName?: string) {
  const parts = [projectName, sessionName].map((part) => part?.trim()).filter(Boolean);
  return parts.length > 0 ? parts.join(" / ") : "Session";
}

  function notifyPermissionRequested(permission: PendingPermission) {
    const key = `${encodeURIComponent(permission.deviceId || "_")}:${encodeURIComponent(permission.id || "_")}`;
    if (notifiedPermissionIdsRef.current.has(key)) return;
    notifiedPermissionIdsRef.current.add(key);
    const title = permission.title || permission.type || "Permission requested";
    const context = resolveNotificationContext(permission.sessionID, permission.projectPath);
    const message = `${notificationSubject(context.projectName, context.sessionName)}: ${title} needs approval.`;
    const target = notificationTarget({ deviceId: permission.deviceId, projectPath: permission.projectPath, sessionID: permission.sessionID, messageID: permission.messageID });
    useWebStore.getState().addNotificationHistory({ title: "opencode needs approval", message, color: "orange", target });
    if (toastNotificationsEnabled) {
      showToast({ title: "opencode needs approval", message, color: "orange", target });
    }
    playAlertSound("input");
    if (!desktopNotificationsEnabled) {
      void logFrontend("info", "desktop notification skipped: disabled by user", { permissionID: permission.id });
      return;
    }
    const pageFocused = document.hasFocus();
    if (pageFocused || notificationPermissionRef.current !== "granted" || !("Notification" in window)) return;
    const notification = new window.Notification("opencode needs approval", { body: message });
    notification.onclick = () => {
      window.focus();
      if (target && openNotificationTarget) openNotificationTarget(target);
      notification.close();
    };
  }

  function notifyQuestionRequested(question: PendingQuestion) {
    const key = `${encodeURIComponent(question.deviceId || "_")}:${encodeURIComponent(question.id || "_")}`;
    if (notifiedQuestionIdsRef.current.has(key)) return;
    notifiedQuestionIdsRef.current.add(key);
    const title = question.questions[0]?.header || "Question requested";
    const context = resolveNotificationContext(question.sessionID, question.projectPath);
    const message = `${notificationSubject(context.projectName, context.sessionName)}: ${title} needs your input.`;
    const target = notificationTarget({ deviceId: question.deviceId, projectPath: question.projectPath, sessionID: question.sessionID, messageID: question.tool?.messageID });
    useWebStore.getState().addNotificationHistory({ title: "opencode needs input", message, color: "orange", target });
    if (toastNotificationsEnabled) {
      showToast({ title: "opencode needs input", message, color: "orange", target });
    }
    playAlertSound("input");
    if (!desktopNotificationsEnabled) {
      void logFrontend("info", "desktop notification skipped: disabled by user", { questionID: question.id });
      return;
    }
    const pageFocused = document.hasFocus();
    if (pageFocused || notificationPermissionRef.current !== "granted" || !("Notification" in window)) return;
    const notification = new window.Notification("opencode needs input", { body: message });
    notification.onclick = () => {
      window.focus();
      if (target && openNotificationTarget) openNotificationTarget(target);
      notification.close();
    };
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

  return {
    notificationPermission,
    notifyPermissionRequested,
    notifyQuestionRequested,
    notifyTaskCompleted,
    playAlertSound,
    requestNotifications,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

function notificationTarget(target: NotificationTarget): NotificationTarget | undefined {
  return Object.values(target).some(Boolean) ? target : undefined;
}
