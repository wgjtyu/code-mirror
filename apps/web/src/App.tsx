import { Component, ErrorInfo, FormEvent, lazy, ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { BrowserRouter, Link, Route, Routes } from "react-router";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Alert,
  AppShell,
  Badge,
  Box,
  Button,
  Card,
  Code,
  Container,
  Group,
  Loader,
  Menu,
  Modal,
  PasswordInput,
  Popover,
  ScrollArea,
  Select,
  SegmentedControl,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
  Title,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { Device, MessageBundle, ModelLimits, OpencodeProject, RegistrationSettings, Session, TokenUsage, changePassword, listDevices, logFrontend, opencode, opencodeEventsURL, registerDevice, registrationConfig, startRegistration, verifyRegistration } from "./api";
import { AuthProvider, AuthState, RequireAdmin, useAuth } from "./auth";
import { PendingPermission, PendingQuestion, PendingQuestionInfo, PromptAgent, QuestionOption, SendShortcut, SessionProjectInfo, useWebStore } from "./store";

type BusyAction = "login" | "registerStart" | "registerVerify" | "refreshDevices" | "registerDevice" | "loadSessions" | "loadMessages" | "sendPrompt";
type BrowserNotificationPermission = NotificationPermission | "unsupported";
type SessionStatusType = "unknown" | "idle" | "busy" | "retry" | "attention";
type PermissionResponse = "once" | "always" | "reject";
declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
    turnstile?: {
      render: (container: HTMLElement, options: Record<string, unknown>) => string;
      reset: (widgetID?: string) => void;
      remove: (widgetID?: string) => void;
    };
  }
}
const MESSAGE_TAIL_LIMIT = 50;
const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY || "";
const AdminPage = lazy(() => import("./AdminPage").then((module) => ({ default: module.AdminPage })));

export function App() {
  const { auth, currentUser, signIn, signOut, clearLocalAuth, refreshCurrentUser } = useAuth();
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [registerStep, setRegisterStep] = useState<"details" | "verify">("details");
  const [registerUsername, setRegisterUsername] = useState("");
  const [registerEmail, setRegisterEmail] = useState("");
  const [registerPassword, setRegisterPassword] = useState("");
  const [registerConfirmPassword, setRegisterConfirmPassword] = useState("");
  const [registerInviteCode, setRegisterInviteCode] = useState("");
  const [registerCode, setRegisterCode] = useState("");
  const [registrationSettings, setRegistrationSettings] = useState<RegistrationSettings>({ enabled: false, requireInvite: false });
  const [turnstileToken, setTurnstileToken] = useState("");
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [changingPassword, setChangingPassword] = useState(false);
  const [devices, setDevices] = useState<Device[]>([]);
  const selectedDeviceId = useWebStore((state) => state.selectedDeviceId);
  const setSelectedDeviceId = useWebStore((state) => state.setSelectedDeviceId);
  const projectPath = useWebStore((state) => state.projectPath);
  const setProjectPath = useWebStore((state) => state.setProjectPath);
  const activeProjectPath = useWebStore((state) => state.activeProjectPath);
  const setActiveProjectPath = useWebStore((state) => state.setActiveProjectPath);
  const projectsByDeviceId = useWebStore((state) => state.projectsByDeviceId);
  const setDeviceProjects = useWebStore((state) => state.setDeviceProjects);
  const sessions = useWebStore((state) => state.sessions);
  const setSessions = useWebStore((state) => state.setSessions);
  const sessionProjectIndex = useWebStore((state) => state.sessionProjectIndex);
  const rememberSessionProjects = useWebStore((state) => state.rememberSessionProjects);
  const selectedSessionId = useWebStore((state) => state.selectedSessionId);
  const setSelectedSessionId = useWebStore((state) => state.setSelectedSessionId);
  const messages = useWebStore((state) => state.messages);
  const setMessages = useWebStore((state) => state.setMessages);
  const modelLimits = useWebStore((state) => state.modelLimits);
  const setModelLimits = useWebStore((state) => state.setModelLimits);
  const [prompt, setPrompt] = useState("");
  const promptAgent = useWebStore((state) => state.promptAgent);
  const setPromptAgent = useWebStore((state) => state.setPromptAgent);
  const sendShortcut = useWebStore((state) => state.sendShortcut);
  const setSendShortcut = useWebStore((state) => state.setSendShortcut);
  const toastNotificationsEnabled = useWebStore((state) => state.toastNotificationsEnabled);
  const setToastNotificationsEnabled = useWebStore((state) => state.setToastNotificationsEnabled);
  const desktopNotificationsEnabled = useWebStore((state) => state.desktopNotificationsEnabled);
  const setDesktopNotificationsEnabled = useWebStore((state) => state.setDesktopNotificationsEnabled);
  const soundAlertsEnabled = useWebStore((state) => state.soundAlertsEnabled);
  const setSoundAlertsEnabled = useWebStore((state) => state.setSoundAlertsEnabled);
  const pendingTaskSessionIds = useWebStore((state) => state.pendingTaskSessionIds);
  const addPendingTaskSession = useWebStore((state) => state.addPendingTaskSession);
  const pendingPermissions = useWebStore((state) => state.pendingPermissions);
  const upsertPendingPermission = useWebStore((state) => state.upsertPendingPermission);
  const removePendingPermission = useWebStore((state) => state.removePendingPermission);
  const pendingQuestions = useWebStore((state) => state.pendingQuestions);
  const upsertPendingQuestion = useWebStore((state) => state.upsertPendingQuestion);
  const removePendingQuestion = useWebStore((state) => state.removePendingQuestion);
  const resetWorkspaceState = useWebStore((state) => state.resetWorkspaceState);
  const [deviceName, setDeviceName] = useState("");
  const [newDeviceId, setNewDeviceId] = useState("");
  const [newDeviceToken, setNewDeviceToken] = useState("");
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [approvingPermissionId, setApprovingPermissionId] = useState("");
  const [answeringQuestionId, setAnsweringQuestionId] = useState("");
  const [eventState, setEventState] = useState<"offline" | "connecting" | "live" | "reconnecting">("offline");
  const [sessionStatus, setSessionStatus] = useState<SessionStatusType>("unknown");
  const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermission>(() => (
    "Notification" in window ? window.Notification.permission : "unsupported"
  ));
  const notificationPermissionRef = useRef<BrowserNotificationPermission>(notificationPermission);
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  const activeProjectPathRef = useRef(activeProjectPath);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const sessionsRef = useRef<Session[]>([]);
  const messageViewport = useRef<HTMLDivElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const notifiedPermissionIdsRef = useRef<Set<string>>(new Set());
  const notifiedQuestionIdsRef = useRef<Set<string>>(new Set());
  const loggedPermissionIdsRef = useRef<Set<string>>(new Set());
  const resolvingSessionProjectIdsRef = useRef<Set<string>>(new Set());
  const contextLimitLogKeyRef = useRef("");
  const modelLimitRefreshKeyRef = useRef("");
  const unsupportedPartLogKeysRef = useRef<Set<string>>(new Set());
  const audioContextRef = useRef<AudioContext | null>(null);

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);
  const recentProjects = normalizeProjects(projectsByDeviceId[selectedDeviceId] || []);
  const devicePendingPermissions = pendingPermissions.filter((permission) => permission.deviceId === selectedDeviceId);
  const devicePendingQuestions = pendingQuestions.filter((question) => question.deviceId === selectedDeviceId);
  const selectedSession = sessions.find((session) => session.id === selectedSessionId);
  const selectedContextUsage = contextUsage(selectedSession, messages, modelLimits);
  const pendingInteractionCount = devicePendingPermissions.length + devicePendingQuestions.length;
  const currentSessionPermissions = devicePendingPermissions.filter((permission) => permission.sessionID === selectedSessionId);
  const currentSessionQuestions = devicePendingQuestions.filter((question) => question.sessionID === selectedSessionId);
  const projectPendingCounts = pendingCountsByProject(devicePendingPermissions, devicePendingQuestions, sessionProjectIndex);

  useEffect(() => {
    selectedDeviceIdRef.current = selectedDeviceId;
    activeProjectPathRef.current = activeProjectPath;
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedDeviceId, activeProjectPath, selectedSessionId]);

  useEffect(() => {
    return () => {
      if (scrollFrameRef.current !== null) window.cancelAnimationFrame(scrollFrameRef.current);
    };
  }, []);

  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      void logFrontend("error", event.message || "frontend error", {
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: event.error instanceof Error ? event.error.stack : undefined,
      });
    };
    const handleRejection = (event: PromiseRejectionEvent) => {
      void logFrontend("error", "frontend unhandled rejection", {
        reason: errorMessage(event.reason),
      });
    };
    window.addEventListener("error", handleError);
    window.addEventListener("unhandledrejection", handleRejection);
    return () => {
      window.removeEventListener("error", handleError);
      window.removeEventListener("unhandledrejection", handleRejection);
    };
  }, []);

  useEffect(() => {
    if (auth !== "anonymous") return;
    let cancelled = false;
    registrationConfig()
      .then((settings) => {
        if (cancelled) return;
        setRegistrationSettings(settings);
        if (!settings.enabled) setAuthMode("login");
      })
      .catch(() => {
        if (!cancelled) setRegistrationSettings({ enabled: false, requireInvite: false });
      });
    return () => { cancelled = true; };
  }, [auth]);

  useEffect(() => {
    if (auth !== "authenticated") return;
    refreshDevices();
  }, [auth]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void refreshProjects(selectedDeviceId);
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    notificationPermissionRef.current = notificationPermission;
  }, [notificationPermission]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    if (messages.length === 0) return;
    scrollMessagesToEnd();
  }, [messages.length, selectedSessionId]);

  useEffect(() => {
    if (!selectedSessionId || messages.length === 0) return;
    for (const message of messages) {
      for (const [partIndex, part] of safeParts(message).entries()) {
        if (!shouldLogUnsupportedPart(part)) continue;
        const type = stringPartValue(part.type) || "unknown";
        const messageID = message.info.id;
        const partID = stringPartValue(part.id) || `part_${partIndex}`;
        const logKey = `${selectedSessionId}:${messageID}:${partID}:${type}`;
        if (unsupportedPartLogKeysRef.current.has(logKey)) continue;
        unsupportedPartLogKeysRef.current.add(logKey);
        void logFrontend("warn", "unsupported message part", {
          sessionID: selectedSessionId,
          messageID,
          partID,
          type,
          keys: Object.keys(part),
          preview: truncateText(formatJSON(redactMessagePart(part)), 3000),
        });
      }
    }
  }, [messages, selectedSessionId]);

  useEffect(() => {
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const modelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    const hasLimit = Boolean(modelLimits[modelKey]?.context);
    const logKey = `${selectedSession.id}:${modelKey}:${hasLimit ? "hit" : "missing"}`;
    if (contextLimitLogKeyRef.current === logKey) return;
    contextLimitLogKeyRef.current = logKey;
    void logFrontend(hasLimit ? "info" : "warn", hasLimit ? "context model limit resolved" : "context model limit missing", {
      sessionID: selectedSession.id,
      modelKey,
      projectPath: activeProjectPath,
      loadedModelLimitCount: Object.keys(modelLimits).length,
      contextLimit: modelLimits[modelKey]?.context,
    });
  }, [activeProjectPath, modelLimits, selectedSession]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !activeProjectPath) return;
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const modelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    if (modelLimits[modelKey]?.context) return;

    const refreshKey = `${selectedDeviceId}:${activeProjectPath}:${modelKey}`;
    if (modelLimitRefreshKeyRef.current === refreshKey) return;
    modelLimitRefreshKeyRef.current = refreshKey;
    void refreshModelLimits(activeProjectPath);
  }, [activeProjectPath, auth, modelLimits, selectedDeviceId, selectedSession]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key !== "j" && key !== "k") return;
      event.preventDefault();
      const nextAgent: PromptAgent = key === "j" ? "plan" : "build";
      setPromptAgent(nextAgent);
      void logFrontend("info", "prompt agent switched by shortcut", { agent: nextAgent });
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [setPromptAgent]);

  useEffect(() => {
    if (auth !== "authenticated") return;
    const handlePromptFocusKey = (event: KeyboardEvent) => {
      if (!shouldFocusPromptFromKey(event)) return;
      const input = promptInputRef.current;
      if (!input) return;
      event.preventDefault();
      input.focus();
      setPrompt((current) => `${current}${event.key}`);
    };
    window.addEventListener("keydown", handlePromptFocusKey);
    return () => window.removeEventListener("keydown", handlePromptFocusKey);
  }, [auth]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) {
      setEventState("offline");
      return;
    }
    setEventState("connecting");
    const source = new EventSource(opencodeEventsURL(selectedDeviceId), { withCredentials: true });
    const handleOpencodeEvent = (event: MessageEvent) => {
      const opencodeEvent = parseOpencodeEvent(event.data);
      if (!opencodeEvent) return;
      applyOpencodeEvent(opencodeEvent);
      if (opencodeEvent.sessionID === selectedSessionIdRef.current && opencodeEvent.completed) {
        void logFrontend("info", "task completed from sse", { sessionID: opencodeEvent.sessionID, type: opencodeEvent.type });
        notifyTaskCompleted(opencodeEvent.sessionID);
        scrollMessagesToEnd();
      }
    };
    source.onopen = () => setEventState("live");
    source.onerror = () => setEventState("reconnecting");
    source.addEventListener("opencode", handleOpencodeEvent);
    return () => {
      source.close();
      setEventState("offline");
    };
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !activeProjectPath || pendingTaskSessionIds.length === 0 || eventState === "live") return;
    let cancelled = false;
    const checkStatus = async () => {
      try {
        const statuses = await opencode<Record<string, { type?: string }>>(selectedDeviceId, {
          method: "GET",
          path: "/session/status",
          projectPath: activeProjectPath,
        });
        if (cancelled) return;
        for (const sessionID of pendingTaskSessionIds) {
          const statusEntry = statuses?.[sessionID];
          if (!statusEntry) {
            void logFrontend("info", "pending session missing from status fallback; clearing pending", { sessionID, selectedSessionId });
            notifyTaskCompleted(sessionID);
            if (sessionID === selectedSessionId) {
              setSessionStatus(hasPendingInteractionForSession(sessionID) ? "attention" : "idle");
            }
            continue;
          }

          const status = normalizeSessionStatus(statusEntry.type || "");
          if (sessionID === selectedSessionId && status !== "unknown") {
            setSessionStatus(hasPendingInteractionForSession(sessionID) ? "attention" : status);
          }
          if (status === "idle") {
            void logFrontend("info", "task completed from status fallback", { sessionID });
            notifyTaskCompleted(sessionID);
          }
        }
      } catch (err) {
        void logFrontend("warn", "session status fallback failed", { error: errorMessage(err) });
      }
    };
    const interval = window.setInterval(checkStatus, 10000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [auth, selectedDeviceId, selectedSessionId, activeProjectPath, pendingTaskSessionIds, eventState]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void refreshPendingQuestions();
  }, [auth, selectedDeviceId]);

  function applyOpencodeEvent(event: OpencodeEvent) {
    const currentDeviceId = selectedDeviceIdRef.current;
    const currentProjectPath = activeProjectPathRef.current;
    const currentSessionId = selectedSessionIdRef.current;
    if ((event.type === "permission.asked" || event.type === "permission.updated") && event.permission) {
      const projectPath = resolvePendingProjectPath(event.permission.sessionID, event.permission.projectPath || event.projectPath);
      const permission = {
        ...event.permission,
        deviceId: event.permission.deviceId || currentDeviceId,
        projectPath,
      };
      if (!projectPath) void resolvePendingSessionProject(event.permission.sessionID);
      const alreadyPending = useWebStore.getState().pendingPermissions.some((current) => current.id === permission.id);
      upsertPendingPermission(permission);
      logPermissionRequested(permission);
      if (permission.sessionID === currentSessionId) setSessionStatus("attention");
      if (!alreadyPending) notifyPermissionRequested(permission);
      return;
    }
    if (event.type === "permission.replied" && event.permissionID) {
      removePendingPermission(event.permissionID);
      notifiedPermissionIdsRef.current.delete(event.permissionID);
      return;
    }
    if (event.type === "question.asked" && event.question) {
      const projectPath = resolvePendingProjectPath(event.question.sessionID, event.question.projectPath || event.projectPath);
      const question = {
        ...event.question,
        deviceId: event.question.deviceId || currentDeviceId,
        projectPath,
      };
      if (!projectPath) void resolvePendingSessionProject(event.question.sessionID);
      const alreadyPending = useWebStore.getState().pendingQuestions.some((current) => current.id === question.id);
      upsertPendingQuestion(question);
      if (question.sessionID === currentSessionId) setSessionStatus("attention");
      if (!alreadyPending) notifyQuestionRequested(question);
      return;
    }
    if ((event.type === "question.replied" || event.type === "question.rejected") && event.questionID) {
      removePendingQuestion(event.questionID);
      notifiedQuestionIdsRef.current.delete(event.questionID);
      return;
    }
    if (event.type === "session.status" && event.sessionID === currentSessionId) {
      setSessionStatus(hasPendingInteractionForSession(event.sessionID) ? "attention" : event.status || "unknown");
      return;
    }
    if (event.type === "session.idle" && event.sessionID === currentSessionId) {
      setSessionStatus("idle");
      return;
    }
    if (event.type === "session.updated" && event.session) {
      const session = event.session;
      rememberSessionProjects([session], event.projectPath || currentProjectPath);
      setSessions((current) => upsertSession(current, session));
      return;
    }
    if (event.type === "message.updated" && event.messageInfo?.sessionID === currentSessionId) {
      const messageInfo = event.messageInfo;
      setMessages((current) => upsertMessageInfo(current, messageInfo));
      scrollMessagesToEnd();
      return;
    }
    if (event.type === "message.removed" && event.sessionID === currentSessionId && event.messageID) {
      setMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      return;
    }
    if (event.type === "message.part.updated" && event.part && stringPartValue(event.part.sessionID) === currentSessionId) {
      setMessages((current) => upsertMessagePart(current, event.part!, event.delta));
      scrollMessagesToEnd();
      return;
    }
    if (event.type === "message.part.removed" && event.sessionID === currentSessionId && event.messageID && event.partID) {
      setMessages((current) => removeMessagePart(current, event.messageID!, event.partID!));
    }
  }

  async function refreshDevices(options: { silent?: boolean } = {}) {
    if (!options.silent) setBusyAction("refreshDevices");
    try {
      const data = await listDevices();
      const nextDevices = Array.isArray(data.devices) ? data.devices : [];
      setDevices(nextDevices);
      setSelectedDeviceId(nextDevices.some((device) => device.id === selectedDeviceId) ? selectedDeviceId : nextDevices[0]?.id || "");
    } finally {
      if (!options.silent) setBusyAction(null);
    }
  }

  async function refreshProjects(deviceId = selectedDeviceId) {
    if (!deviceId) return;
    try {
      const projects = await opencode<unknown>(deviceId, { method: "GET", path: "/project" });
      setDeviceProjects(deviceId, normalizeProjects(projects));
    } catch (err) {
      void logFrontend("warn", "recent projects refresh failed", { deviceID: deviceId, error: errorMessage(err) });
    }
  }

  function scrollMessagesToEnd() {
    if (scrollFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }

    const startedAt = performance.now();
    const timeoutMs = 5000;
    let stableFrames = 0;
    let lastScrollHeight = -1;

    const tick = () => {
      const viewport = messageViewport.current;
      if (!viewport) {
        if (performance.now() - startedAt < timeoutMs) {
          scrollFrameRef.current = window.requestAnimationFrame(tick);
          return;
        }
        void logFrontend("warn", "message auto-scroll timed out", { reason: "missing viewport" });
        scrollFrameRef.current = null;
        return;
      }

      viewport.scrollTop = viewport.scrollHeight;

      const isHeightStable = viewport.scrollHeight === lastScrollHeight;
      const isAtBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
      stableFrames = isHeightStable && isAtBottom ? stableFrames + 1 : 0;
      lastScrollHeight = viewport.scrollHeight;

      if (stableFrames >= 2) {
        scrollFrameRef.current = null;
        return;
      }

      if (performance.now() - startedAt >= timeoutMs) {
        void logFrontend("warn", "message auto-scroll timed out", {
          reason: "unstable layout",
          scrollTop: viewport.scrollTop,
          clientHeight: viewport.clientHeight,
          scrollHeight: viewport.scrollHeight,
        });
        scrollFrameRef.current = null;
        return;
      }

      scrollFrameRef.current = window.requestAnimationFrame(tick);
    };

    scrollFrameRef.current = window.requestAnimationFrame(tick);
  }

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
    const pendingSessions = useWebStore.getState().pendingTaskSessionIds;
    if (!pendingSessions.includes(sessionID)) {
      void logFrontend("info", "task notification skipped: session is not pending", { sessionID });
      return;
    }
    useWebStore.getState().removePendingTaskSession(sessionID);
    const title = sessionsRef.current.find((session) => session.id === sessionID)?.title || "Current session";
    const message = `${title} is idle.`;
    if (toastNotificationsEnabled) {
      notifications.show({
        title: "opencode task completed",
        message,
        color: "green",
      });
    }
    playAlertSound("done");
    if (!desktopNotificationsEnabled) {
      void logFrontend("info", "desktop notification skipped: disabled by user", { sessionID });
      return;
    }
    const pageFocused = document.hasFocus();
    if (pageFocused) {
      void logFrontend("info", "desktop notification skipped: page focused", { sessionID, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    if (notificationPermissionRef.current !== "granted") {
      void logFrontend("info", "desktop notification skipped: permission not granted", { sessionID, permission: notificationPermissionRef.current, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    if (!("Notification" in window)) {
      void logFrontend("warn", "desktop notification skipped: unsupported", { sessionID, visibilityState: document.visibilityState, pageFocused });
      return;
    }
    const notification = new window.Notification("opencode task completed", { body: message });
    void logFrontend("info", "desktop notification shown", { sessionID, visibilityState: document.visibilityState, pageFocused });
    notification.onclick = () => {
      window.focus();
      scrollMessagesToEnd();
      notification.close();
    };
  }

  function notifyPermissionRequested(permission: PendingPermission) {
    if (notifiedPermissionIdsRef.current.has(permission.id)) return;
    notifiedPermissionIdsRef.current.add(permission.id);
    const title = permission.title || permission.type || "Permission requested";
    const message = `${title} needs approval.`;
    if (toastNotificationsEnabled) {
      notifications.show({
        title: "opencode needs approval",
        message,
        color: "orange",
      });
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
      notification.close();
    };
  }

  function logPermissionRequested(permission: PendingPermission) {
    if (loggedPermissionIdsRef.current.has(permission.id)) return;
    loggedPermissionIdsRef.current.add(permission.id);
    void logFrontend("warn", "permission requested", {
      permissionID: permission.id,
      sessionID: permission.sessionID,
      messageID: permission.messageID,
      callID: permission.callID,
      type: permission.type,
      title: permission.title,
      pattern: permission.pattern,
      metadataKeys: permission.metadata ? Object.keys(permission.metadata) : [],
      preview: permission.metadata ? truncateText(formatJSON(redactMessagePart(permission.metadata)), 3000) : undefined,
    });
  }

  function notifyQuestionRequested(question: PendingQuestion) {
    if (notifiedQuestionIdsRef.current.has(question.id)) return;
    notifiedQuestionIdsRef.current.add(question.id);
    const title = question.questions[0]?.header || "Question requested";
    const message = `${title} needs your input.`;
    if (toastNotificationsEnabled) {
      notifications.show({
        title: "opencode needs input",
        message,
        color: "orange",
      });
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
      notification.close();
    };
  }

  function hasPendingInteractionForSession(sessionID: string) {
    const hasPermission = useWebStore.getState().pendingPermissions.some((permission) => (
      permission.deviceId === selectedDeviceId && permission.sessionID === sessionID
    ));
    const hasQuestion = useWebStore.getState().pendingQuestions.some((question) => (
      question.deviceId === selectedDeviceId && question.sessionID === sessionID
    ));
    return hasPermission || hasQuestion;
  }

  function resolvePendingProjectPath(sessionID: string, explicitProjectPath = "") {
    if (explicitProjectPath) return explicitProjectPath;
    return useWebStore.getState().sessionProjectIndex[sessionID]?.projectPath || "";
  }

  async function resolvePendingSessionProject(sessionID: string) {
    const deviceId = selectedDeviceIdRef.current;
    if (!deviceId || !sessionID || resolvingSessionProjectIdsRef.current.has(sessionID)) return;
    resolvingSessionProjectIdsRef.current.add(sessionID);
    try {
      const session = normalizeSession(await opencode<Record<string, unknown>>(deviceId, {
        method: "GET",
        path: `/session/${sessionID}`,
      }));
      rememberSessionProjects([session]);
      const projectPath = session.directory || "";
      if (!projectPath) return;
      for (const permission of useWebStore.getState().pendingPermissions) {
        if (permission.sessionID === sessionID && !permission.projectPath) upsertPendingPermission({ ...permission, projectPath });
      }
      for (const question of useWebStore.getState().pendingQuestions) {
        if (question.sessionID === sessionID && !question.projectPath) upsertPendingQuestion({ ...question, projectPath });
      }
    } catch (err) {
      void logFrontend("warn", "pending session project resolve failed", { sessionID, error: errorMessage(err) });
    } finally {
      resolvingSessionProjectIdsRef.current.delete(sessionID);
    }
  }

  function ensureAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioContextRef.current) audioContextRef.current = new AudioContextClass();
    return audioContextRef.current;
  }

  function playAlertSound(kind: "done" | "input") {
    if (!soundAlertsEnabled) {
      void logFrontend("info", "alert sound skipped: disabled by user", { kind });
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
      frequencies.forEach((frequency, index) => {
        const start = now + index * 0.12;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = "sine";
        oscillator.frequency.setValueAtTime(frequency, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.08, start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.11);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.12);
      });
      void logFrontend("info", "alert sound played", { kind });
    };
    if (context.state === "suspended") {
      context.resume().then(play).catch((err) => {
        void logFrontend("warn", "alert sound skipped: resume failed", { kind, error: errorMessage(err) });
      });
      return;
    }
    play();
  }

  async function refreshPendingQuestions() {
    if (!selectedDeviceId) return;
    try {
      const data = await opencode<unknown[]>(selectedDeviceId, {
        method: "GET",
        path: "/question",
      });
      const questions = normalizeQuestionList(data, selectedDeviceId, "").map((question) => ({
        ...question,
        projectPath: resolvePendingProjectPath(question.sessionID, question.projectPath),
      }));
      for (const question of questions) upsertPendingQuestion(question);
      for (const question of questions) {
        if (!question.projectPath) void resolvePendingSessionProject(question.sessionID);
      }
      if (questions.some((question) => question.sessionID === selectedSessionId)) setSessionStatus("attention");
    } catch (err) {
      void logFrontend("warn", "pending question refresh failed", { error: errorMessage(err) });
    }
  }

  async function respondToQuestion(question: PendingQuestion, answers: string[][]) {
    if (!selectedDeviceId) return;
    setAnsweringQuestionId(question.id);
    setError("");
    try {
      await opencode<boolean>(question.deviceId || selectedDeviceId, {
        method: "POST",
        path: `/question/${question.id}/reply`,
        query: question.projectPath ? new URLSearchParams({ directory: question.projectPath }).toString() : undefined,
        projectPath: question.projectPath || activeProjectPath || projectPath.trim(),
        body: { answers },
      });
      removePendingQuestion(question.id);
      notifiedQuestionIdsRef.current.delete(question.id);
      void logFrontend("info", "question response sent", { questionID: question.id, sessionID: question.sessionID });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "question response failed", { questionID: question.id, error: errorMessage(err) });
    } finally {
      setAnsweringQuestionId("");
    }
  }

  async function rejectQuestion(question: PendingQuestion) {
    if (!selectedDeviceId) return;
    setAnsweringQuestionId(question.id);
    setError("");
    try {
      await opencode<boolean>(question.deviceId || selectedDeviceId, {
        method: "POST",
        path: `/question/${question.id}/reject`,
        query: question.projectPath ? new URLSearchParams({ directory: question.projectPath }).toString() : undefined,
        projectPath: question.projectPath || activeProjectPath || projectPath.trim(),
      });
      removePendingQuestion(question.id);
      notifiedQuestionIdsRef.current.delete(question.id);
      void logFrontend("info", "question rejected", { questionID: question.id, sessionID: question.sessionID });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "question reject failed", { questionID: question.id, error: errorMessage(err) });
    } finally {
      setAnsweringQuestionId("");
    }
  }

  async function submitLogin(event: FormEvent) {
    event.preventDefault();
    setBusyAction("login");
    setError("");
    try {
      await signIn(username, password);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function submitRegisterStart(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!registerUsername.trim()) {
      setError("Username is required.");
      return;
    }
    if (!registerEmail.trim()) {
      setError("Email is required.");
      return;
    }
    if (registerPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (registerPassword !== registerConfirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    if (registrationSettings.requireInvite && !registerInviteCode.trim()) {
      setError("Invite code is required.");
      return;
    }
    if (!turnstileToken) {
      setError("Complete the verification challenge before requesting an email code.");
      return;
    }
    setBusyAction("registerStart");
    try {
      await startRegistration(registerUsername.trim(), registerEmail.trim(), registerPassword, turnstileToken, registerInviteCode.trim() || undefined);
      setRegisterStep("verify");
      setRegisterCode("");
      notifications.show({ title: "Verification email sent", message: "Check your inbox for the Code Mirror verification code.", color: "blue" });
    } catch (err) {
      setError(errorMessage(err));
      setTurnstileToken("");
      window.turnstile?.reset();
    } finally {
      setBusyAction(null);
    }
  }

  async function submitRegisterVerify(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!registerCode.trim()) {
      setError("Verification code is required.");
      return;
    }
    setBusyAction("registerVerify");
    try {
      await verifyRegistration(registerEmail.trim(), registerCode.trim());
      await refreshCurrentUser();
      notifications.show({ title: "Account created", message: "Welcome to Code Mirror.", color: "green" });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function resetRegisterForm() {
    setRegisterStep("details");
    setRegisterUsername("");
    setRegisterEmail("");
    setRegisterPassword("");
    setRegisterConfirmPassword("");
    setRegisterInviteCode("");
    setRegisterCode("");
    setTurnstileToken("");
    setError("");
    window.turnstile?.reset();
  }

  function resetAuthForms() {
    setAuthMode("login");
    setUsername("");
    setPassword("");
    resetRegisterForm();
  }

  function resetPasswordForm() {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setPasswordError("");
  }

  async function submitPasswordChange(event: FormEvent) {
    event.preventDefault();
    setPasswordError("");
    if (!currentPassword.trim()) {
      setPasswordError("Current password is required.");
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError("New password must be at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("New passwords do not match.");
      return;
    }
    setChangingPassword(true);
    try {
      await changePassword(currentPassword, newPassword);
      notifications.show({ title: "Password updated", message: "Your password has been changed.", color: "green" });
      setPasswordModalOpen(false);
      resetPasswordForm();
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      setChangingPassword(false);
    }
  }

  async function submitLogout() {
    setError("");
    try {
      await signOut();
    } catch (err) {
      void logFrontend("warn", "logout request failed", { error: errorMessage(err) });
      clearLocalAuth();
    } finally {
      resetWorkspaceState();
      resetAuthForms();
      setDevices([]);
      setNewDeviceId("");
      setNewDeviceToken("");
      setPrompt("");
      setSessionStatus("unknown");
      setEventState("offline");
      resetPasswordForm();
      notifications.show({ title: "Signed out", message: "Local session state was cleared.", color: "blue" });
    }
  }

  async function submitDevice(event: FormEvent) {
    event.preventDefault();
    setBusyAction("registerDevice");
    setError("");
    try {
      const data = await registerDevice(deviceName);
      setNewDeviceId(data.device.id);
      setNewDeviceToken(data.token);
      setDeviceName("");
      await refreshDevices({ silent: true });
      setSelectedDeviceId(data.device.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function loadSessions(pathOverride?: string) {
    if (!selectedDeviceId) return;
    const requestProjectPath = (pathOverride ?? projectPath).trim();
    if (!requestProjectPath) return;
    if (pathOverride !== undefined) setProjectPath(requestProjectPath);
    setBusyAction("loadSessions");
    setError("");
    try {
      const data = await opencode<Session[]>(selectedDeviceId, {
        method: "GET",
        path: "/session",
        query: new URLSearchParams({ directory: requestProjectPath }).toString(),
        projectPath: requestProjectPath,
      });
      const nextSessions = normalizeSessions(data);
      rememberSessionProjects(nextSessions, requestProjectPath);
      setActiveProjectPath(requestProjectPath);
      setSessions(nextSessions);
      setSelectedSessionId(nextSessions[0]?.id || "");
      setMessages([]);
      setSessionStatus("unknown");
      await refreshModelLimits(requestProjectPath);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function openProject(path: string) {
    const nextPath = path.trim();
    if (!nextPath) return;
    void loadSessions(nextPath);
  }

  async function refreshModelLimits(requestProjectPath = activeProjectPath || projectPath.trim()) {
    if (!selectedDeviceId || !requestProjectPath) return;
    void logFrontend("info", "model limits refresh started", {
      deviceID: selectedDeviceId,
      projectPath: requestProjectPath,
      selectedSessionID: selectedSessionId,
    });
    try {
      const limits = await opencode<ModelLimits>(selectedDeviceId, {
        method: "GET",
        path: "/cm/model-limits",
        projectPath: requestProjectPath,
      });
      setModelLimits(limits || {});
      void logFrontend("info", "model limits refresh loaded", {
        deviceID: selectedDeviceId,
        projectPath: requestProjectPath,
        modelLimitCount: Object.keys(limits || {}).length,
        selectedSessionID: selectedSessionId,
      });
    } catch (err) {
      void logFrontend("warn", "model limits refresh failed", {
        deviceID: selectedDeviceId,
        projectPath: requestProjectPath,
        selectedSessionID: selectedSessionId,
        error: errorMessage(err),
      });
    }
  }

  async function loadMessages(sessionId = selectedSessionId, options: { silent?: boolean; scrollToEnd?: boolean } = {}) {
    if (!selectedDeviceId || !sessionId) return;
    if (!options.silent) {
      setBusyAction("loadMessages");
      setError("");
    }
    try {
      const data = await opencode<MessageBundle[]>(selectedDeviceId, {
        method: "GET",
        path: `/session/${sessionId}/message`,
        query: `cmTail=${MESSAGE_TAIL_LIMIT}`,
        projectPath: activeProjectPath || projectPath.trim(),
      });
      setMessages(normalizeMessageBundles(data));
      setSelectedSessionId(sessionId);
      setSessionStatus("unknown");
      if (options.scrollToEnd !== false) scrollMessagesToEnd();
    } catch (err) {
      if (!options.silent) setError(errorMessage(err));
    } finally {
      if (!options.silent) setBusyAction(null);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    await submitPrompt();
  }

  async function submitPrompt() {
    if (!selectedDeviceId || !selectedSessionId || !prompt.trim()) return;
    if (busyAction === "sendPrompt") return;
    setBusyAction("sendPrompt");
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/prompt_async`,
        projectPath: activeProjectPath || projectPath.trim(),
        body: { agent: promptAgent, parts: [{ type: "text", text: prompt }] },
      });
      addPendingTaskSession(selectedSessionId);
      void logFrontend("info", "task session marked pending", { sessionID: selectedSessionId });
      setSessionStatus("busy");
      setPrompt("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!isSendShortcutEvent(event, sendShortcut)) return;
    event.preventDefault();
    void submitPrompt();
  }

  async function respondToPermission(permission: PendingPermission, response: PermissionResponse) {
    if (!selectedDeviceId) return;
    setApprovingPermissionId(permission.id);
    setError("");
    try {
      await opencode<boolean>(permission.deviceId || selectedDeviceId, {
        method: "POST",
        path: `/session/${permission.sessionID}/permissions/${permission.id}`,
        projectPath: permission.projectPath || activeProjectPath || projectPath.trim(),
        body: { response },
      });
      removePendingPermission(permission.id);
      notifiedPermissionIdsRef.current.delete(permission.id);
      void logFrontend("info", "permission response sent", { permissionID: permission.id, sessionID: permission.sessionID, response });
    } catch (err) {
      setError(errorMessage(err));
      void logFrontend("warn", "permission response failed", { permissionID: permission.id, error: errorMessage(err) });
    } finally {
      setApprovingPermissionId("");
    }
  }

  if (auth === "checking") {
    return (
      <Box className="boot-screen">
        <Loader color="blue" />
        <Text c="dimmed" fw={600}>Checking control link...</Text>
      </Box>
    );
  }

  if (auth === "anonymous") {
    return (
      <Box className="page-shell login-shell">
        <Card className="login-card" shadow="xl" padding="xl" radius="xl" withBorder>
          <Stack gap="lg">
            <Box>
              <Text className="eyebrow">Code Mirror</Text>
              <Title order={1} className="hero-title">Remote opencode control plane</Title>
              <Text c="dimmed" mt="md">Sign in to reach your private Agent tunnel. Raw opencode ports stay local.</Text>
            </Box>
            {registrationSettings.enabled && (
              <SegmentedControl
                value={authMode}
                onChange={(value) => { setAuthMode(value as "login" | "register"); setError(""); }}
                data={[{ value: "login", label: "Sign in" }, { value: "register", label: "Create account" }]}
                fullWidth
              />
            )}
            {authMode === "login" ? (
              <form onSubmit={submitLogin}>
                <Stack gap="md">
                  <TextInput label="Username or email" value={username} onChange={(event) => setUsername(event.currentTarget.value)} />
                  <PasswordInput label="Password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} placeholder="Password" />
                  <Button type="submit" loading={busyAction === "login"} size="md">Enter console</Button>
                </Stack>
              </form>
            ) : registerStep === "details" ? (
              <form onSubmit={submitRegisterStart}>
                <Stack gap="md">
                  <TextInput label="Username" value={registerUsername} onChange={(event) => setRegisterUsername(event.currentTarget.value)} />
                  <TextInput label="Email" type="email" value={registerEmail} onChange={(event) => setRegisterEmail(event.currentTarget.value)} />
                  <PasswordInput label="Password" value={registerPassword} onChange={(event) => setRegisterPassword(event.currentTarget.value)} autoComplete="new-password" />
                  <PasswordInput label="Confirm password" value={registerConfirmPassword} onChange={(event) => setRegisterConfirmPassword(event.currentTarget.value)} autoComplete="new-password" />
                  {registrationSettings.requireInvite && (
                    <TextInput label="Invite code" value={registerInviteCode} onChange={(event) => setRegisterInviteCode(event.currentTarget.value)} />
                  )}
                  <TurnstileWidget siteKey={TURNSTILE_SITE_KEY} onToken={setTurnstileToken} />
                  <Button type="submit" loading={busyAction === "registerStart"} size="md">Send verification code</Button>
                </Stack>
              </form>
            ) : (
              <form onSubmit={submitRegisterVerify}>
                <Stack gap="md">
                  <Alert color="blue" title="Check your email">We sent a verification code to {registerEmail.trim()}.</Alert>
                  <TextInput label="Verification code" value={registerCode} onChange={(event) => setRegisterCode(event.currentTarget.value)} />
                  <Button type="submit" loading={busyAction === "registerVerify"} size="md">Verify and create account</Button>
                  <Button type="button" variant="subtle" onClick={resetRegisterForm}>Use a different email</Button>
                </Stack>
              </form>
            )}
            {error && <Alert color="red" title={authMode === "login" ? "Sign in failed" : "Registration failed"}>{error}</Alert>}
          </Stack>
        </Card>
      </Box>
    );
  }

  return (
    <AppShell header={{ height: 72 }} className="page-shell console-shell">
      <Modal opened={passwordModalOpen} onClose={() => { setPasswordModalOpen(false); resetPasswordForm(); }} title="Change password" centered>
        <form onSubmit={submitPasswordChange}>
          <Stack gap="md">
            <PasswordInput label="Current password" value={currentPassword} onChange={(event) => setCurrentPassword(event.currentTarget.value)} autoComplete="current-password" />
            <PasswordInput label="New password" value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} autoComplete="new-password" />
            <PasswordInput label="Confirm new password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.currentTarget.value)} autoComplete="new-password" />
            {passwordError && <Alert color="red" title="Password update failed">{passwordError}</Alert>}
            <Group justify="flex-end" gap="xs">
              <Button variant="light" onClick={() => { setPasswordModalOpen(false); resetPasswordForm(); }}>Cancel</Button>
              <Button type="submit" loading={changingPassword}>Update password</Button>
            </Group>
          </Stack>
        </form>
      </Modal>
      <Modal opened={settingsModalOpen} onClose={() => setSettingsModalOpen(false)} title="Settings" centered>
        <Stack gap="lg">
          <Stack gap="xs">
            <Title order={3} size="h5">Composer</Title>
            <Select
              label="Send shortcut"
              value={sendShortcut}
              onChange={(value) => setSendShortcut((value || "shift-enter") as SendShortcut)}
              data={sendShortcutOptions()}
              allowDeselect={false}
            />
            <Text size="xs" c="dimmed">Current send shortcut: {sendShortcutLabel(sendShortcut)}</Text>
          </Stack>
          <Stack gap="xs">
            <Title order={3} size="h5">Notifications</Title>
            <Switch
              label="In-app toast notifications"
              checked={toastNotificationsEnabled}
              onChange={(event) => setToastNotificationsEnabled(event.currentTarget.checked)}
            />
            <Switch
              label="Desktop notifications"
              description={notificationPermission === "denied" ? "Browser permission is denied. Enable notifications in browser settings." : "Only shown when this page is not focused."}
              checked={desktopNotificationsEnabled}
              onChange={(event) => setDesktopNotificationsEnabled(event.currentTarget.checked)}
            />
            {notificationPermission === "default" && desktopNotificationsEnabled && (
              <Button variant="light" onClick={requestNotifications}>Enable browser notifications</Button>
            )}
            {notificationPermission === "granted" && <Badge color="green" variant="light">browser notifications allowed</Badge>}
          </Stack>
          <Stack gap="xs">
            <Title order={3} size="h5">Sound alerts</Title>
            <Switch
              label="Play sounds for completions and input requests"
              checked={soundAlertsEnabled}
              onChange={(event) => setSoundAlertsEnabled(event.currentTarget.checked)}
            />
            <Button variant="light" disabled={!soundAlertsEnabled} onClick={() => playAlertSound("input")}>Test sound</Button>
          </Stack>
        </Stack>
      </Modal>
      <Modal opened={deviceModalOpen} onClose={() => setDeviceModalOpen(false)} title="Add device" centered>
        <Stack gap="md">
          {newDeviceToken && (
            <Alert color="cyan" title="Device registered">
              <Stack gap={4}>
                <Text size="sm">Device ID: <Code>{newDeviceId}</Code></Text>
                <Text size="sm">Device token: <Code>{newDeviceToken}</Code></Text>
              </Stack>
            </Alert>
          )}
          <form onSubmit={submitDevice}>
            <Stack gap="sm">
              <TextInput label="New device" value={deviceName} onChange={(event) => setDeviceName(event.currentTarget.value)} placeholder="Mac Studio" />
              <Button type="submit" disabled={!deviceName.trim()} loading={busyAction === "registerDevice"}>Register device</Button>
            </Stack>
          </form>
        </Stack>
      </Modal>
      <AppShell.Header className="app-navbar">
        <Box className="app-navbar-inner">
          <Box className="navbar-brand">
            <Text className="eyebrow" mb={2}>Code Mirror</Text>
            <Title order={1} className="navbar-title">Remote work console</Title>
          </Box>
          <Group gap="xs" className="topbar-actions">
            <NavbarInboxPopover
              count={pendingInteractionCount}
              questions={devicePendingQuestions}
              permissions={devicePendingPermissions}
              answeringQuestionId={answeringQuestionId}
              approvingPermissionId={approvingPermissionId}
              onRespondQuestion={respondToQuestion}
              onRejectQuestion={rejectQuestion}
              onRespondPermission={respondToPermission}
            />
            {notificationPermission === "default" && (
              <Button variant="light" onClick={requestNotifications}>Enable notifications</Button>
            )}
            {notificationPermission === "granted" && <Badge color="green" variant="light">notifications on</Badge>}
            {currentUser && (
              <Menu position="bottom-end" shadow="md" width={200}>
                <Menu.Target>
                  <Button variant="light" rightSection={<span aria-hidden="true">▾</span>}>{currentUser.username}</Button>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item onClick={() => setSettingsModalOpen(true)}>Settings</Menu.Item>
                  <Menu.Item onClick={() => setPasswordModalOpen(true)}>Change password</Menu.Item>
                  <Menu.Item color="red" onClick={submitLogout}>Logout</Menu.Item>
                </Menu.Dropdown>
              </Menu>
            )}
            {currentUser?.role === "admin" && <Button component={Link} to="/admin" variant="light">后台管理</Button>}
          </Group>
        </Box>
      </AppShell.Header>
      <AppShell.Main className="app-main">
      <Container fluid px={{ base: "md", sm: "xl" }} py={{ base: "md", sm: "xl" }}>
      {error && <Alert color="red" title="Request failed" mb="md">{error}</Alert>}

        <Box className="console-grid">
        <Box className="left-sidebar">
        <Card className="console-panel device-panel" shadow="sm" padding="lg" radius="xl" withBorder>
          <Group justify="space-between" mb="md">
            <Group gap="xs">
              <Title order={2} size="h4">Devices</Title>
              <Badge variant="light">{devices.length}</Badge>
            </Group>
            <Group gap="xs">
              <Button size="xs" variant="light" onClick={() => refreshDevices()} loading={busyAction === "refreshDevices"}>Refresh</Button>
              <Button size="xs" onClick={() => setDeviceModalOpen(true)}>Add device</Button>
            </Group>
          </Group>
          <Stack gap="sm">
            {devices.length === 0 && (
              <div className="empty-state">
                <strong>No devices yet</strong>
                <span>Register an agent device to start a tunnel.</span>
              </div>
            )}
            {devices.map((device) => (
              <Card key={device.id} component="button" type="button" className={device.id === selectedDeviceId ? "select-card active" : "select-card"} onClick={() => setSelectedDeviceId(device.id)} withBorder>
                <Group justify="space-between" align="flex-start" gap="xs" wrap="nowrap">
                  <Box>
                    <Group gap="xs"><span className={device.online ? "device-dot online" : "device-dot"} /><Text fw={700}>{device.name}</Text></Group>
                    <Code className="wrap-code">{device.id}</Code>
                  </Box>
                  <Badge color={device.online ? "green" : device.revoked ? "red" : "gray"} variant="light">
                    {device.online ? "online" : device.revoked ? "revoked" : "offline"}
                  </Badge>
                </Group>
              </Card>
            ))}
          </Stack>
        </Card>

        <Card className="console-panel project-panel" shadow="sm" padding="lg" radius="xl" withBorder>
          <Group justify="space-between" mb="md">
            <Title order={2} size="h4">Project</Title>
            <Button size="xs" variant="light" onClick={() => refreshProjects()}>Refresh projects</Button>
          </Group>
          <Stack className="project-content" gap="sm">
            <RecentProjectsList projects={recentProjects} currentPath={projectPath} pendingCounts={projectPendingCounts} onSelect={openProject} />
            <Group className="project-open-row" gap="xs" align="flex-end" wrap="nowrap">
              <TextInput className="project-path-input" label="Project path" value={projectPath} onChange={(event) => setProjectPath(event.currentTarget.value)} placeholder="/Users/you/project" />
              <Button onClick={() => loadSessions()} disabled={!selectedDeviceId || !projectPath.trim()} loading={busyAction === "loadSessions"}>Open</Button>
            </Group>
          </Stack>
        </Card>
        </Box>

        <Card className="console-panel session-list-panel" shadow="sm" padding="lg" radius="xl" withBorder>
          <Group justify="space-between" mb="md">
            <Title order={2} size="h4">{selectedDevice?.name || "No device"}</Title>
            <Badge color={selectedDevice?.online ? "green" : "gray"} variant="light">{selectedDevice?.online ? "tunnel live" : "waiting"}</Badge>
          </Group>
          {selectedDevice && <Text size="sm" c="dimmed" mb="md">Device ID: <Code>{selectedDevice.id}</Code></Text>}
          {activeProjectPath && <Text size="sm" c="dimmed" mb="md">Project: <Code className="wrap-code">{activeProjectPath}</Code></Text>}
          <ScrollArea h={{ base: 280, lg: 460 }} mt="md" offsetScrollbars>
          <Stack gap="sm" pr="xs">
            {sessions.length === 0 && (
              <div className="empty-state">
                <strong>No sessions loaded</strong>
                <span>Choose a recent project or enter a path from the Project card.</span>
              </div>
            )}
            {sessions.map((session) => {
              const sessionPendingCount = pendingCountForSession(session.id, devicePendingPermissions, devicePendingQuestions);
              const sessionNeedsInput = sessionPendingCount > 0;
              return (
              <Card key={session.id} component="button" type="button" className={session.id === selectedSessionId ? "select-card active" : "select-card"} onClick={() => loadMessages(session.id)} withBorder>
                <Group justify="space-between" gap="xs" wrap="nowrap">
                  <Text fw={700}>{session.title || "Untitled session"}</Text>
                  {sessionNeedsInput && <Badge color="orange" variant="filled" size="xs">{sessionPendingCount} input</Badge>}
                </Group>
                <Code className="wrap-code">{session.id}</Code>
              </Card>
            );})}
          </Stack>
          </ScrollArea>
        </Card>

        <Card className="console-panel chat-panel" shadow="sm" padding="lg" radius="xl" withBorder>
          <Group justify="space-between" mb="md" className="session-header">
            <Box>
              <Title order={2} size="h4">{selectedSession?.title || "Session"}</Title>
              {selectedSessionId && <Text size="xs" c="dimmed"><Code>{selectedSessionId}</Code></Text>}
            </Box>
            <Group gap="xs">
              {selectedContextUsage && <ContextUsageBadge usage={selectedContextUsage} />}
              <Badge color={eventState === "live" ? "green" : eventState === "reconnecting" ? "yellow" : "gray"} variant="light">{eventState}</Badge>
              <Badge color={sessionStatus === "attention" ? "orange" : sessionStatus === "busy" ? "yellow" : sessionStatus === "idle" ? "green" : sessionStatus === "retry" ? "orange" : "gray"} variant="light">{sessionStatus === "attention" ? "needs input" : sessionStatus}</Badge>
              {currentSessionQuestions.length > 0 && <Badge color="orange" variant="filled">{currentSessionQuestions.length} question</Badge>}
              {currentSessionPermissions.length > 0 && <Badge color="orange" variant="filled">{currentSessionPermissions.length} approval</Badge>}
              <Badge color="blue" variant="light">{messages.length} latest messages</Badge>
            </Group>
          </Group>
          <ScrollArea h={{ base: 420, lg: "58vh" }} offsetScrollbars viewportRef={messageViewport}>
          <Stack gap="sm" pr="xs">
            {messages.length === 0 && (
              <div className="empty-state">
                <strong>No messages in this view</strong>
                <span>Select a session to load its latest messages.</span>
              </div>
            )}
            {messages.map((message) => {
              const blocks = messageBlocks(message);
              if (blocks.length === 0) return null;
              return (
                <Card key={message.info.id} className="message-card" withBorder>
                  <Badge color={message.info.role === "assistant" ? "blue" : "cyan"} variant="light" mb="xs">{message.info.role || "message"}</Badge>
                  <Stack gap="xs">{blocks}</Stack>
                </Card>
              );
            })}
          </Stack>
          </ScrollArea>
          <form onSubmit={sendPrompt} className="composer">
            <Box className="composer-main">
              <Textarea ref={promptInputRef} minRows={4} value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)} onKeyDown={handlePromptKeyDown} placeholder="Ask opencode to work in the selected project..." />
            </Box>
            <Box className="composer-side">
              <Button className="composer-send" type="submit" disabled={!selectedSessionId || !prompt.trim()} loading={busyAction === "sendPrompt"}>Send</Button>
              <Text size="xs" c="dimmed" ta="center">Send: {sendShortcutLabel(sendShortcut)}</Text>
                <Box className="composer-mode" data-mode={promptAgent}>
                  <SegmentedControl
                    size="xs"
                    value={promptAgent}
                    onChange={(value) => setPromptAgent(value as PromptAgent)}
                    data={[
                      { label: <Tooltip label="Ctrl+J" withArrow><span>Plan</span></Tooltip>, value: "plan" },
                      { label: <Tooltip label="Ctrl+K" withArrow><span>Build</span></Tooltip>, value: "build" },
                    ]}
                  />
                </Box>
            </Box>
          </form>
        </Card>
        </Box>
      </Container>
      </AppShell.Main>
    </AppShell>
  );
}

type ErrorBoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void logFrontend("error", "frontend render crashed", {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <main className="boot error-screen">
          <section>
            <p className="eyebrow">Code Mirror</p>
            <h1>Console crashed</h1>
            <p className="muted">The error was logged. Reload the page after fixing the data or connection issue.</p>
            <pre>{this.state.error.message}</pre>
            <button onClick={() => window.location.reload()}>Reload</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

function normalizeSessions(value: unknown): Session[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((session, index) => ({
    ...normalizeSession(session),
    id: stringValue(session.id, `session_${index}`),
  }));
}

function normalizeProjects(value: unknown): OpencodeProject[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((project, index) => {
    const time = isObject(project.time) ? project.time : {};
    return {
      id: stringValue(project.id, `project_${index}`),
      worktree: stringValue(project.worktree, stringPartValue(project.directory)),
      vcsDir: stringPartValue(project.vcsDir),
      vcs: stringPartValue(project.vcs),
      time: {
        created: optionalNumberValue(time.created),
        initialized: optionalNumberValue(time.initialized),
      },
    };
  }).filter((project) => project.worktree).sort((a, b) => projectSortTime(b) - projectSortTime(a));
}

function projectSortTime(project: OpencodeProject) {
  return project.time?.initialized || project.time?.created || 0;
}

function projectDisplayName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

function formatProjectTime(project: OpencodeProject) {
  const time = projectSortTime(project);
  if (!time) return "";
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function normalizeMessageBundles(value: unknown): MessageBundle[] {
  if (!Array.isArray(value)) {
    throw new Error(`unexpected message response shape: ${typeof value}`);
  }
  return value.filter(isObject).map((message, index) => {
    const info = isObject(message.info) ? message.info : {};
    return {
      info: {
        id: stringValue(info.id, `message_${index}`),
        role: typeof info.role === "string" ? info.role : undefined,
        time: typeof info.time === "number" ? info.time : undefined,
      },
      parts: Array.isArray(message.parts) ? message.parts.filter(isObject) : [],
    };
  });
}

type OpencodeEvent = {
  type: string;
  projectPath?: string;
  sessionID?: string;
  permissionID?: string;
  questionID?: string;
  messageID?: string;
  partID?: string;
  status?: SessionStatusType;
  completed?: boolean;
  messageInfo?: Record<string, unknown>;
  part?: Record<string, unknown>;
  delta?: string;
  session?: Session;
  permission?: PendingPermission;
  question?: PendingQuestion;
};

function safeParts(message: MessageBundle) {
  return Array.isArray(message.parts) ? message.parts : [];
}

function messageBlocks(message: MessageBundle) {
  const blocks = safeParts(message).map(renderPartBlock).filter(Boolean);
  return blocks;
}

function renderPartBlock(part: MessageBundle["parts"][number], index: number) {
  const type = stringPartValue(part.type);
  if (type === "step-start") return null;
  if (type === "reasoning" && !partText(part).trim()) return null;
  if (type === "step-finish") return <StepFinishBlock key={partKey(part, index)} part={part} />;
  if (type === "patch") return <PatchBlock key={partKey(part, index)} part={part} />;
  if (type === "tool") return <ToolBlock key={partKey(part, index)} part={part} />;
  if (type === "file") return <FileBlock key={partKey(part, index)} part={part} />;
  if (type === "subtask") return <SubtaskBlock key={partKey(part, index)} part={part} />;
  if (type === "agent") return <AgentBlock key={partKey(part, index)} part={part} />;
  if (type === "retry") return <RetryBlock key={partKey(part, index)} part={part} />;
  if (type === "compaction") return <CompactionBlock key={partKey(part, index)} part={part} />;
  if (type === "snapshot") return null;

  const text = partText(part);
  if (text.trim()) return <MarkdownBlock key={partKey(part, index)} text={text} muted={type === "reasoning"} />;
  return <UnknownPartBlock key={partKey(part, index)} part={part} />;
}

function MarkdownBlock({ text, muted = false }: { text: string; muted?: boolean }) {
  return (
    <Box className={muted ? "markdown-content reasoning-text" : "markdown-content"}>
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </Box>
  );
}

function ToolBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const tool = stringPartValue(part.tool) || "tool";
  const state = isObject(part.state) ? part.state : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input : isObject(part.input) ? part.input : {};
  const output = formattedPartValue(state.output ?? part.output);
  const title = stringPartValue(state.title) || toolTitle(tool, input);
  const failed = status === "failed" || status === "error";

  return (
    <Card className="tool-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{tool}</Text>
        </Box>
        <Badge color={failed ? "red" : "green"} variant="light">{status}</Badge>
      </Group>
      {output && (
        <details className="tool-output">
          <summary>Output</summary>
          <Code block>{truncateText(output, 4000)}</Code>
        </details>
      )}
      {Object.keys(input).length > 0 && (
        <details className="tool-output">
          <summary>Input</summary>
          <Code block>{truncateText(formatJSON(input), 4000)}</Code>
        </details>
      )}
    </Card>
  );
}

function PatchBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const files = Array.isArray(part.files) ? part.files.map((file) => stringPartValue(file)).filter(Boolean) : [];
  return (
    <Card className="patch-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Changed files</Text>
          <Text size="xs" c="dimmed">{files.length ? files.join(", ") : "Patch recorded"}</Text>
        </Box>
        <Badge color="blue" variant="light">patch</Badge>
      </Group>
    </Card>
  );
}

function StepFinishBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const reason = stringPartValue(part.reason) || "completed";
  const tokens = normalizeTokens(part.tokens);
  const total = tokenTotal(tokens);
  const cost = optionalNumberValue(part.cost);
  return (
    <Card className="event-card step-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Step {reason}</Text>
          <Text size="xs" c="dimmed">
            {total > 0 ? `${formatTokenCount(total)} tokens` : "Assistant step finished"}
            {cost !== undefined && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}
          </Text>
        </Box>
        <Badge color={reason === "error" ? "red" : "gray"} variant="light">step</Badge>
      </Group>
    </Card>
  );
}

function FileBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const filename = stringPartValue(part.filename) || shortPath(stringPartValue(part.url)) || "file";
  const mime = stringPartValue(part.mime);
  return <EventBlock title={filename} detail={mime || "File attached"} badge="file" color="cyan" />;
}

function SubtaskBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const description = stringPartValue(part.description) || stringPartValue(part.prompt) || "Subtask started";
  const agent = stringPartValue(part.agent);
  return <EventBlock title={description} detail={agent ? `Agent ${agent}` : "Subtask"} badge="subtask" color="violet" />;
}

function AgentBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const name = stringPartValue(part.name) || "agent";
  return <EventBlock title={`Agent ${name}`} detail="Generated agent context" badge="agent" color="violet" />;
}

function RetryBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const attempt = numberValue(part.attempt);
  const error = isObject(part.error) ? stringPartValue(part.error.message) : stringPartValue(part.error);
  return <EventBlock title={attempt ? `Retry ${attempt}` : "Retrying"} detail={error || "The assistant retried this step"} badge="retry" color="orange" />;
}

function CompactionBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const automatic = part.auto === true ? "Automatic" : "Manual";
  const overflow = part.overflow === true ? " · context overflow" : "";
  return <EventBlock title={`${automatic} compaction`} detail={`Conversation context compacted${overflow}`} badge="compact" color="blue" />;
}

function EventBlock({ title, detail, badge, color }: { title: string; detail: string; badge: string; color: string }) {
  return (
    <Card className="event-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">{title}</Text>
          <Text size="xs" c="dimmed">{detail}</Text>
        </Box>
        <Badge color={color} variant="light">{badge}</Badge>
      </Group>
    </Card>
  );
}

function UnknownPartBlock({ part }: { part: MessageBundle["parts"][number] }) {
  const type = stringPartValue(part.type) || "unknown";
  const extractedText = partText(part).trim();
  const diff = stringPartValue(part.diff) || stringPartValue(part.patch);
  if (extractedText) return <MarkdownBlock text={extractedText} muted={type === "reasoning"} />;
  return (
    <Card className="event-card unknown-part-card" withBorder>
      <Group justify="space-between" gap="xs" wrap="nowrap">
        <Box>
          <Text fw={700} size="sm">Additional message event</Text>
          <Text size="xs" c="dimmed">Type: {type}</Text>
        </Box>
        <Badge color="gray" variant="light">raw</Badge>
      </Group>
      {diff && (
        <details className="tool-output" open>
          <summary>Diff</summary>
          <Code block>{truncateText(diff, 6000)}</Code>
        </details>
      )}
      <details className="tool-output">
        <summary>Details</summary>
        <Code block>{truncateText(formatJSON(redactMessagePart(part)), 6000)}</Code>
      </details>
    </Card>
  );
}

type ContextUsage = {
  used: number;
  limit?: number;
  percent?: number;
  tokens?: TokenUsage;
  modelKey?: string;
  modelName?: string;
  cost?: number;
};

function ContextUsageBadge({ usage }: { usage: ContextUsage }) {
  const color = usage.percent === undefined ? "blue" : usage.percent >= 90 ? "red" : usage.percent >= 70 ? "orange" : "blue";
  const summary = usage.percent === undefined
    ? `${formatTokenCount(usage.used)} tokens`
    : `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.limit || 0)} · ${usage.percent}% used`;
  return (
    <Tooltip
      withArrow
      multiline
      w={280}
      label={(
        <Stack gap={4}>
          <Text size="xs" fw={800}>Context</Text>
          <Text size="xs">{summary}</Text>
          {usage.modelKey && <Text size="xs">Model: {usage.modelName || usage.modelKey}</Text>}
          {usage.tokens && <Text size="xs">Input {formatTokenCount(usage.tokens.input || 0)} · Output {formatTokenCount(usage.tokens.output || 0)} · Reasoning {formatTokenCount(usage.tokens.reasoning || 0)}</Text>}
          {usage.tokens?.cache && <Text size="xs">Cache read {formatTokenCount(usage.tokens.cache.read || 0)} · write {formatTokenCount(usage.tokens.cache.write || 0)}</Text>}
          {usage.cost !== undefined && usage.cost > 0 && <Text size="xs">Cost ${usage.cost.toFixed(4)}</Text>}
        </Stack>
      )}
    >
      <Badge className="context-usage-badge" color={color} variant="light">
        Context {usage.percent === undefined ? formatTokenCount(usage.used) : `${usage.percent}%`}
      </Badge>
    </Tooltip>
  );
}

function pendingCountForSession(sessionID: string, permissions: PendingPermission[], questions: PendingQuestion[]) {
  return permissions.filter((permission) => permission.sessionID === sessionID).length
    + questions.filter((question) => question.sessionID === sessionID).length;
}

function pendingCountsByProject(permissions: PendingPermission[], questions: PendingQuestion[], sessionProjectIndex: Record<string, SessionProjectInfo>) {
  const counts: Record<string, number> = {};
  for (const item of [...permissions, ...questions]) {
    const projectPath = item.projectPath || sessionProjectIndex[item.sessionID]?.projectPath;
    if (!projectPath) continue;
    counts[projectPath] = (counts[projectPath] || 0) + 1;
  }
  return counts;
}

function RecentProjectsList({
  projects,
  currentPath,
  pendingCounts,
  onSelect,
}: {
  projects: OpencodeProject[];
  currentPath: string;
  pendingCounts: Record<string, number>;
  onSelect: (path: string) => void;
}) {
  return (
    <Box className="recent-projects-list">
      {projects.length === 0 ? (
        <Text size="xs" c="dimmed">No recent opencode projects found. Enter a path manually.</Text>
      ) : (
        <Stack gap={6}>
          {projects.map((project) => {
            const active = project.worktree === currentPath.trim();
            const pendingCount = pendingCounts[project.worktree] || 0;
            return (
              <button key={project.id || project.worktree} type="button" className={active ? "recent-project active" : "recent-project"} onClick={() => onSelect(project.worktree)}>
                <span>
                  <strong>{projectDisplayName(project.worktree)}</strong>
                  <small>{project.worktree}</small>
                </span>
                <span className="recent-project-meta">
                  {pendingCount > 0 && <Badge color="orange" variant="filled" size="xs">{pendingCount}</Badge>}
                  {project.vcs && <Badge color="gray" variant="light" size="xs">{project.vcs}</Badge>}
                  {active && <Badge color="blue" variant="filled" size="xs">current</Badge>}
                  <small>{formatProjectTime(project)}</small>
                </span>
              </button>
            );
          })}
        </Stack>
      )}
    </Box>
  );
}

function NavbarInboxPopover({
  count,
  questions,
  permissions,
  answeringQuestionId,
  approvingPermissionId,
  onRespondQuestion,
  onRejectQuestion,
  onRespondPermission,
}: {
  count: number;
  questions: PendingQuestion[];
  permissions: PendingPermission[];
  answeringQuestionId: string;
  approvingPermissionId: string;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
}) {
  return (
    <Popover width={420} position="bottom-end" shadow="xl" withArrow>
      <Popover.Target>
        <Button className={count > 0 ? "navbar-inbox-button active" : "navbar-inbox-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "orange" : "blue"}>
          Inbox({count})
        </Button>
      </Popover.Target>
      <Popover.Dropdown className="navbar-inbox-dropdown">
        {count === 0 ? (
          <div className="empty-state compact">
            <strong>No pending interactions</strong>
            <span>Questions and permission requests will appear here.</span>
          </div>
        ) : (
          <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
            <QuestionInbox questions={questions} answeringQuestionId={answeringQuestionId} onRespond={onRespondQuestion} onReject={onRejectQuestion} />
            <PermissionInbox permissions={permissions} approvingPermissionId={approvingPermissionId} onRespond={onRespondPermission} />
          </ScrollArea.Autosize>
        )}
      </Popover.Dropdown>
    </Popover>
  );
}

function QuestionInbox({
  questions,
  answeringQuestionId,
  onRespond,
  onReject,
}: {
  questions: PendingQuestion[];
  answeringQuestionId: string;
  onRespond: (question: PendingQuestion, answers: string[][]) => void;
  onReject: (question: PendingQuestion) => void;
}) {
  if (questions.length === 0) return null;

  return (
    <Stack gap="sm" mb="md">
      {questions.map((question) => (
        <QuestionCard
          key={question.id}
          question={question}
          busy={answeringQuestionId === question.id}
          onRespond={onRespond}
          onReject={onReject}
        />
      ))}
    </Stack>
  );
}

function QuestionCard({
  question,
  busy,
  onRespond,
  onReject,
}: {
  question: PendingQuestion;
  busy: boolean;
  onRespond: (question: PendingQuestion, answers: string[][]) => void;
  onReject: (question: PendingQuestion) => void;
}) {
  const [selected, setSelected] = useState<Record<number, string[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const answers = question.questions.map((item, index) => {
    const values = selected[index] || [];
    const customValue = item.custom ? (custom[index] || "").trim() : "";
    return customValue ? [...values, customValue] : values;
  });
  const canSubmit = answers.every((answer) => answer.length > 0);

  function toggleOption(item: PendingQuestionInfo, index: number, label: string) {
    setSelected((current) => {
      const values = current[index] || [];
      if (!item.multiple) return { ...current, [index]: [label] };
      return values.includes(label)
        ? { ...current, [index]: values.filter((value) => value !== label) }
        : { ...current, [index]: [...values, label] };
    });
  }

  return (
    <Card className="question-card" withBorder>
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="orange" variant="filled">question</Badge>
            <Badge color="blue" variant="light">{question.questions.length} prompt{question.questions.length === 1 ? "" : "s"}</Badge>
          </Group>
          <Text fw={800}>opencode needs input</Text>
          <Text size="xs" c="dimmed">Session <Code>{question.sessionID}</Code></Text>
        </Box>
        <Text size="xs" c="dimmed">{formatTime(question.createdAt)}</Text>
      </Group>
      <Stack gap="sm" mt="md">
        {question.questions.map((item, index) => (
          <Card key={`${question.id}_${index}`} className="question-item" withBorder>
            <Group gap="xs" mb="xs">
              <Badge color="blue" variant="light">{item.header || `Question ${index + 1}`}</Badge>
              {item.multiple && <Badge color="cyan" variant="light">multi-select</Badge>}
              {item.custom && <Badge color="gray" variant="light">custom</Badge>}
            </Group>
            <Text fw={700} size="sm">{item.question}</Text>
            <Stack gap={6} mt="sm">
              {item.options.map((option) => {
                const checked = (selected[index] || []).includes(option.label);
                return (
                  <label key={option.label} className={checked ? "question-option active" : "question-option"}>
                    <input
                      type={item.multiple ? "checkbox" : "radio"}
                      checked={checked}
                      onChange={() => toggleOption(item, index, option.label)}
                    />
                    <span>
                      <strong>{option.label}</strong>
                      <small>{option.description}</small>
                    </span>
                  </label>
                );
              })}
            </Stack>
            {item.custom && (
              <TextInput
                mt="sm"
                size="xs"
                label="Custom answer"
                value={custom[index] || ""}
                onChange={(event) => setCustom((current) => ({ ...current, [index]: event.currentTarget.value }))}
                placeholder="Type your answer"
              />
            )}
          </Card>
        ))}
      </Stack>
      <Group gap="xs" mt="md">
        <Button size="xs" color="green" loading={busy} disabled={!canSubmit} onClick={() => onRespond(question, answers)}>Submit answer</Button>
        <Button size="xs" color="red" variant="light" loading={busy} onClick={() => onReject(question)}>Reject</Button>
      </Group>
    </Card>
  );
}

function PermissionInbox({
  permissions,
  approvingPermissionId,
  onRespond,
}: {
  permissions: PendingPermission[];
  approvingPermissionId: string;
  onRespond: (permission: PendingPermission, response: PermissionResponse) => void;
}) {
  if (permissions.length === 0) return null;

  return (
    <Stack gap="sm" mb="md">
      {permissions.map((permission) => (
        <Card key={permission.id} className="permission-card" withBorder>
          <Group justify="space-between" align="flex-start" gap="sm">
            <Box>
              <Group gap="xs" mb={6}>
                <Badge color="orange" variant="filled">approval</Badge>
                {permission.type && <Badge color="blue" variant="light">{permission.type}</Badge>}
              </Group>
              <Text fw={800}>{permission.title || "opencode requests permission"}</Text>
              <Text size="xs" c="dimmed">Session <Code>{permission.sessionID}</Code></Text>
            </Box>
            <Text size="xs" c="dimmed">{formatTime(permission.createdAt)}</Text>
          </Group>
          {permission.pattern && (
            <Text size="sm" mt="sm">Pattern: <Code>{Array.isArray(permission.pattern) ? permission.pattern.join(", ") : permission.pattern}</Code></Text>
          )}
          <PermissionRequestSummary permission={permission} />
          {permission.metadata && Object.keys(permission.metadata).length > 0 && (
            <details className="permission-metadata">
              <summary>Details</summary>
              <Code block>{truncateText(formatJSON(redactMessagePart(permission.metadata)), 4000)}</Code>
            </details>
          )}
          <Group gap="xs" mt="md">
            <Button size="xs" color="green" loading={approvingPermissionId === permission.id} onClick={() => onRespond(permission, "once")}>Allow once</Button>
            <Button size="xs" color="blue" variant="light" loading={approvingPermissionId === permission.id} onClick={() => onRespond(permission, "always")}>Always allow</Button>
            <Button size="xs" color="red" variant="light" loading={approvingPermissionId === permission.id} onClick={() => onRespond(permission, "reject")}>Reject</Button>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}

function PermissionRequestSummary({ permission }: { permission: PendingPermission }) {
  const summary = permissionSummary(permission);
  if (!summary.hasContent) return null;

  return (
    <Stack gap={6} mt="sm">
      {(summary.tool || summary.action) && (
        <Group gap="xs">
          {summary.tool && <Badge color="blue" variant="light">tool: {summary.tool}</Badge>}
          {summary.action && <Badge color="cyan" variant="light">action: {summary.action}</Badge>}
        </Group>
      )}
      {summary.description && <Text size="sm">{summary.description}</Text>}
      {summary.path && <Text size="sm">Target: <Code>{summary.path}</Code></Text>}
      {summary.command && (
        <Box>
          <Text size="xs" c="dimmed" mb={4}>Command</Text>
          <Code block>{truncateText(summary.command, 1600)}</Code>
        </Box>
      )}
      {summary.input && (
        <details className="permission-metadata">
          <summary>Request input</summary>
          <Code block>{truncateText(formatJSON(redactMessagePart(summary.input)), 3000)}</Code>
        </details>
      )}
    </Stack>
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function permissionSummary(permission: PendingPermission) {
  const metadata = permission.metadata || {};
  const input = firstObjectValue(metadata.input, metadata.params, metadata.arguments, metadata.arg, metadata.call);
  const tool = firstStringValue(metadata.tool, metadata.toolName, metadata.name, input?.tool, input?.toolName);
  const action = firstStringValue(metadata.action, metadata.type, input?.action, input?.type);
  const description = firstStringValue(metadata.description, metadata.summary, metadata.message, input?.description, input?.summary, input?.message);
  const command = firstStringValue(metadata.command, input?.command, metadata.cmd, input?.cmd);
  const path = firstStringValue(
    metadata.path,
    metadata.filePath,
    metadata.filename,
    metadata.url,
    input?.path,
    input?.filePath,
    input?.filename,
    input?.url,
  );
  const compactInput = input && Object.keys(input).length > 0 ? input : undefined;

  return {
    tool,
    action,
    description,
    command,
    path,
    input: compactInput,
    hasContent: Boolean(tool || action || description || command || path || compactInput),
  };
}

function firstStringValue(...values: unknown[]) {
  for (const value of values) {
    const text = stringPartValue(value).trim();
    if (text) return text;
  }
  return "";
}

function firstObjectValue(...values: unknown[]) {
  for (const value of values) {
    if (isObject(value)) return value;
  }
  return undefined;
}

function partText(part: MessageBundle["parts"][number]) {
  const directText = stringPartValue(part.text)
    || stringPartValue(part.content)
    || stringPartValue(part.message)
    || stringPartValue(part.summary)
    || stringPartValue(part.description)
    || stringPartValue(part.title)
    || stringPartValue(part.output)
    || stringPartValue(part.result);
  if (directText) return directText;

  const nestedText = nestedPartText(part.content)
    || nestedPartText(part.message)
    || nestedPartText(part.data)
    || nestedPartText(part.output)
    || nestedPartText(part.result)
    || nestedPartText(part.error);
  if (nestedText) return nestedText;

  return "";
}

function shouldLogUnsupportedPart(part: MessageBundle["parts"][number]) {
  const type = stringPartValue(part.type);
  if (type === "reasoning" && !partText(part).trim()) return false;
  if (type === "step-start" || type === "snapshot") return false;
  if (["step-finish", "patch", "tool", "file", "subtask", "agent", "retry", "compaction"].includes(type)) return false;
  if (partText(part).trim()) return false;
  return true;
}

function partKey(part: MessageBundle["parts"][number], index: number) {
  return stringPartValue(part.id) || `part_${index}`;
}

function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") {
    return `Read ${shortPath(stringPartValue(input.filePath))}`;
  }
  if (tool === "apply_patch") {
    return "Edited files";
  }
  if (tool === "bash") {
    return stringPartValue(input.description) || `Ran ${truncateText(stringPartValue(input.command), 90)}`;
  }
  if (tool === "todowrite") {
    return "Updated task list";
  }
  if (tool === "skill") {
    return `Loaded ${stringPartValue(input.name) || "skill"}`;
  }
  if (tool === "task") {
    return stringPartValue(input.description) || "Ran subagent task";
  }
  return `Used ${tool}`;
}

function shortPath(path: string) {
  if (!path) return "file";
  const marker = "/code-mirror/";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) return path.slice(markerIndex + marker.length);
  return path.split("/").filter(Boolean).slice(-3).join("/") || path;
}

function truncateText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}\n… truncated ${text.length - maxLength} characters`;
}

function formatJSON(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formattedPartValue(value: unknown) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) || isObject(value)) return formatJSON(value);
  return "";
}

function redactMessagePart(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMessagePart);
  if (!isObject(value)) return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      redacted[key] = typeof item === "string" ? `[redacted, ${item.length} chars]` : "[redacted]";
      continue;
    }
    if (key === "reasoningEncryptedContent") {
      redacted[key] = typeof item === "string" ? `[redacted encrypted reasoning, ${item.length} chars]` : "[redacted encrypted reasoning]";
      continue;
    }
    redacted[key] = redactMessagePart(item);
  }
  return redacted;
}

function isSensitiveKey(key: string) {
  return /password|passwd|secret|token|api[_-]?key|authorization|credential/i.test(key);
}

function nestedPartText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(nestedPartText).filter(Boolean).join("\n");
  }
  if (!isObject(value)) return "";

  const directText = stringPartValue(value.text)
    || stringPartValue(value.content)
    || stringPartValue(value.message)
    || stringPartValue(value.summary)
    || stringPartValue(value.description)
    || stringPartValue(value.title)
    || stringPartValue(value.output)
    || stringPartValue(value.result);
  if (directText) return directText;
  const error = isObject(value.error) ? nestedPartText(value.error) : stringPartValue(value.error);
  if (error) return error;
  return "";
}

function stringPartValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function contextUsage(session: Session | undefined, messages: MessageBundle[], modelLimits: ModelLimits): ContextUsage | null {
  if (!session) return null;
  const stepTokens = latestStepFinishTokens(messages);
  const tokens = stepTokens || session.tokens;
  const used = tokenTotal(tokens);
  if (!used) return null;
  const modelKey = session.model?.providerID && session.model?.id ? `${session.model.providerID}/${session.model.id}` : undefined;
  const modelLimit = modelKey ? modelLimits[modelKey] : undefined;
  const limit = modelLimit?.context;
  const percent = limit && limit > 0 ? Math.round((used / limit) * 100) : undefined;
  return {
    used,
    limit,
    percent,
    tokens,
    modelKey,
    modelName: modelLimit?.name,
    cost: session.cost,
  };
}

function latestStepFinishTokens(messages: MessageBundle[]): TokenUsage | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const parts = safeParts(messages[messageIndex]);
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex--) {
      const part = parts[partIndex];
      if (stringPartValue(part.type) !== "step-finish") continue;
      const tokens = normalizeTokens(part.tokens);
      if (tokenTotal(tokens)) return tokens;
    }
  }
  return undefined;
}

function tokenTotal(tokens?: TokenUsage) {
  if (!tokens) return 0;
  if (tokens.total && tokens.total > 0) return tokens.total;
  return (tokens.input || 0) + (tokens.output || 0) + (tokens.reasoning || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0);
}

function formatTokenCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  return value.toLocaleString();
}

function formatTime(value: number) {
  if (!value) return "";
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function isSendShortcutEvent(event: React.KeyboardEvent<HTMLTextAreaElement>, shortcut: SendShortcut) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return false;
  if (shortcut === "shift-enter") return event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (shortcut === "ctrl-enter") return event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey;
  if (shortcut === "meta-enter") return event.metaKey && !event.shiftKey && !event.ctrlKey && !event.altKey;
  if (shortcut === "enter") return !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  return false;
}

function sendShortcutLabel(shortcut: SendShortcut) {
  if (shortcut === "shift-enter") return "Shift+Enter";
  if (shortcut === "ctrl-enter") return "Ctrl+Enter";
  if (shortcut === "meta-enter") return isMacPlatform() ? "Cmd+Enter" : "Meta+Enter";
  return "Enter";
}

function sendShortcutOptions() {
  return [
    { value: "shift-enter", label: "Shift + Enter" },
    { value: "ctrl-enter", label: "Ctrl + Enter" },
    { value: "meta-enter", label: isMacPlatform() ? "Cmd + Enter" : "Meta + Enter" },
    { value: "enter", label: "Enter" },
  ];
}

function isMacPlatform() {
  return /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);
}

function parseOpencodeEvent(data: string): OpencodeEvent | null {
  const wrapper = parseJSON(data);
  if (!isObject(wrapper)) return null;

  const rawBody = parseEventBody(wrapper.body);
  const payload = isObject(rawBody) && isObject(rawBody.payload) ? rawBody.payload : rawBody;
  const wrapperProjectPath = stringPartValue(wrapper.projectPath);
  const context = isObject(rawBody) ? { ...rawBody, projectPath: stringPartValue(rawBody.projectPath) || wrapperProjectPath } : wrapper;
  if (!isObject(payload)) return null;

  const type = stringPartValue(payload.type) || stringPartValue(wrapper.event);
  const properties = isObject(payload.properties) ? payload.properties : {};
  const sessionID = eventSessionID(properties);
  const event: OpencodeEvent = { type, sessionID, projectPath: wrapperProjectPath || stringPartValue(context.projectPath) };

  if (type === "session.idle") return { ...event, completed: true, status: "idle" };
  if (type === "session.status") {
    const status = properties.status;
    const statusType = isObject(status) ? stringPartValue(status.type) : stringPartValue(status);
    return { ...event, status: normalizeSessionStatus(statusType), completed: statusType === "idle" };
  }
  if (type === "permission.asked" || type === "permission.updated") {
    const permission = normalizePermission(properties, context, type);
    return permission ? { ...event, sessionID: permission.sessionID, permissionID: permission.id, permission } : event;
  }
  if (type === "permission.replied") {
    return {
      ...event,
      permissionID: stringPartValue(properties.permissionID) || stringPartValue(properties.requestID) || stringPartValue(properties.id),
    };
  }
  if (type === "question.asked") {
    const question = normalizeQuestion(properties, context);
    return question ? { ...event, sessionID: question.sessionID, questionID: question.id, question } : event;
  }
  if (type === "question.replied" || type === "question.rejected") {
    return {
      ...event,
      questionID: stringPartValue(properties.requestID) || stringPartValue(properties.questionID) || stringPartValue(properties.id),
    };
  }
  if (type === "session.updated") {
    const info = isObject(properties.info) ? properties.info : properties;
    const session = normalizeSession(info);
    return { ...event, sessionID: session.id || sessionID, session };
  }
  if (type === "message.updated") {
    const info = isObject(properties.info) ? properties.info : {};
    return { ...event, sessionID: stringPartValue(info.sessionID) || sessionID, messageID: stringPartValue(info.id), messageInfo: info };
  }
  if (type === "message.removed") {
    return { ...event, messageID: stringPartValue(properties.messageID) || stringPartValue(properties.messageId) };
  }
  if (type === "message.part.updated") {
    const part = isObject(properties.part) ? properties.part : undefined;
    return {
      ...event,
      sessionID: stringPartValue(part?.sessionID) || sessionID,
      messageID: stringPartValue(part?.messageID),
      partID: stringPartValue(part?.id),
      part,
      delta: stringPartValue(properties.delta),
    };
  }
  if (type === "message.part.removed") {
    return {
      ...event,
      messageID: stringPartValue(properties.messageID) || stringPartValue(properties.messageId),
      partID: stringPartValue(properties.partID) || stringPartValue(properties.partId),
    };
  }
  return event;
}

function eventSessionID(properties: Record<string, unknown>) {
  return stringPartValue(properties.sessionID) || stringPartValue(properties.sessionId);
}

function normalizeSessionStatus(value: string): SessionStatusType {
  if (value === "idle" || value === "busy" || value === "retry" || value === "attention") return value;
  return "unknown";
}

function normalizePermission(properties: Record<string, unknown>, context: Record<string, unknown>, eventType: string): PendingPermission | null {
  const source = isObject(properties.permission) ? properties.permission : properties;
  const id = stringPartValue(source.id) || stringPartValue(source.permissionID) || stringPartValue(source.requestID);
  const sessionID = stringPartValue(source.sessionID) || stringPartValue(source.sessionId);
  if (!id || !sessionID) return null;

  const rawPattern = source.pattern;
  const pattern = typeof rawPattern === "string"
    ? rawPattern
    : Array.isArray(rawPattern)
      ? rawPattern.map(stringPartValue).filter(Boolean)
      : undefined;

  return {
    id,
    deviceId: stringPartValue(context.deviceId),
    projectPath: stringPartValue(context.projectPath) || stringPartValue(context.directory),
    sessionID,
    messageID: stringPartValue(source.messageID) || stringPartValue(source.messageId),
    callID: stringPartValue(source.callID) || stringPartValue(source.callId),
    type: stringPartValue(source.type) || eventType,
    title: stringPartValue(source.title) || "opencode requests permission",
    pattern,
    metadata: isObject(source.metadata) ? source.metadata : undefined,
    createdAt: numberValue(isObject(source.time) ? source.time.created : undefined) || Date.now(),
  };
}

function normalizeQuestionList(value: unknown, deviceId: string, projectPath: string) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => isObject(item) ? normalizeQuestion(item, { deviceId, projectPath }) : null).filter((item): item is PendingQuestion => Boolean(item));
}

function normalizeQuestion(properties: Record<string, unknown>, context: Record<string, unknown>): PendingQuestion | null {
  const source = isObject(properties.question) ? properties.question : properties;
  const id = stringPartValue(source.id) || stringPartValue(source.requestID) || stringPartValue(source.questionID);
  const sessionID = stringPartValue(source.sessionID) || stringPartValue(source.sessionId);
  if (!id || !sessionID) return null;

  const questions = Array.isArray(source.questions)
    ? source.questions.map(normalizeQuestionInfo).filter((item): item is PendingQuestionInfo => Boolean(item))
    : [];
  if (questions.length === 0) return null;

  const tool = isObject(source.tool) ? source.tool : undefined;
  return {
    id,
    deviceId: stringPartValue(context.deviceId),
    projectPath: stringPartValue(context.projectPath) || stringPartValue(context.directory),
    sessionID,
    questions,
    tool: tool ? {
      messageID: stringPartValue(tool.messageID) || stringPartValue(tool.messageId),
      callID: stringPartValue(tool.callID) || stringPartValue(tool.callId),
    } : undefined,
    createdAt: numberValue(source.createdAt) || numberValue(isObject(source.time) ? source.time.created : undefined) || Date.now(),
  };
}

function normalizeQuestionInfo(value: unknown): PendingQuestionInfo | null {
  if (!isObject(value)) return null;
  const question = stringPartValue(value.question);
  const header = stringPartValue(value.header);
  if (!question || !header) return null;
  const options = Array.isArray(value.options) ? value.options.map(normalizeQuestionOption).filter((item): item is QuestionOption => Boolean(item)) : [];
  return {
    question,
    header,
    options,
    multiple: value.multiple === true,
    custom: value.custom !== false,
  };
}

function normalizeQuestionOption(value: unknown): QuestionOption | null {
  if (!isObject(value)) return null;
  const label = stringPartValue(value.label);
  if (!label) return null;
  return {
    label,
    description: stringPartValue(value.description),
  };
}

function normalizeSession(value: Record<string, unknown>): Session {
  const model = isObject(value.model) ? value.model : undefined;
  return {
    id: stringValue(value.id, ""),
    title: typeof value.title === "string" ? value.title : undefined,
    directory: stringPartValue(value.directory),
    projectID: stringPartValue(value.projectID) || stringPartValue(value.projectId),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : undefined,
    cost: optionalNumberValue(value.cost),
    tokens: normalizeTokens(value.tokens),
    model: model ? {
      id: stringPartValue(model.id),
      providerID: stringPartValue(model.providerID),
      variant: stringPartValue(model.variant),
    } : undefined,
  };
}

function normalizeTokens(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const cache = isObject(value.cache) ? value.cache : undefined;
  const tokens: TokenUsage = {
    total: optionalNumberValue(value.total),
    input: optionalNumberValue(value.input),
    output: optionalNumberValue(value.output),
    reasoning: optionalNumberValue(value.reasoning),
    cache: cache ? {
      read: optionalNumberValue(cache.read),
      write: optionalNumberValue(cache.write),
    } : undefined,
  };
  return tokenTotal(tokens) ? tokens : undefined;
}

function upsertSession(sessions: Session[], session: Session) {
  if (!session.id) return sessions;
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}

function normalizeMessageInfo(info: Record<string, unknown>, fallbackId: string): MessageBundle["info"] {
  return {
    id: stringValue(info.id, fallbackId),
    role: typeof info.role === "string" ? info.role : undefined,
    time: typeof info.time === "number" ? info.time : undefined,
  };
}

function upsertMessageInfo(messages: MessageBundle[], info: Record<string, unknown>) {
  const id = stringPartValue(info.id);
  if (!id) return messages;
  const normalized = normalizeMessageInfo(info, id);
  const index = messages.findIndex((message) => message.info.id === id);
  if (index < 0) return [...messages, { info: normalized, parts: [] }];
  return messages.map((message, messageIndex) => (
    messageIndex === index ? { ...message, info: { ...message.info, ...normalized } } : message
  ));
}

function upsertMessagePart(messages: MessageBundle[], part: Record<string, unknown>, delta?: string) {
  const messageID = stringPartValue(part.messageID);
  const partID = stringPartValue(part.id);
  if (!messageID || !partID) return messages;

  const nextPart = { ...part };
  const messageIndex = messages.findIndex((message) => message.info.id === messageID);
  if (messageIndex < 0) {
    return [...messages, { info: { id: messageID }, parts: [nextPart] }];
  }

  return messages.map((message, index) => {
    if (index !== messageIndex) return message;
    const partIndex = message.parts.findIndex((item) => stringPartValue(item.id) === partID);
    if (partIndex < 0) return { ...message, parts: [...message.parts, nextPart] };

    const existing = message.parts[partIndex];
    const merged = mergePart(existing, nextPart, delta);
    return {
      ...message,
      parts: message.parts.map((item, itemIndex) => itemIndex === partIndex ? merged : item),
    };
  });
}

function mergePart(existing: Record<string, unknown>, next: Record<string, unknown>, delta?: string) {
  if (!delta) return next;
  const type = stringPartValue(next.type) || stringPartValue(existing.type);
  if (type !== "text" && type !== "reasoning") return next;
  const currentText = stringPartValue(existing.text);
  return { ...existing, ...next, text: `${currentText}${delta}` };
}

function removeMessagePart(messages: MessageBundle[], messageID: string, partID: string) {
  return messages.map((message) => {
    if (message.info.id !== messageID) return message;
    return { ...message, parts: message.parts.filter((part) => stringPartValue(part.id) !== partID) };
  });
}

function parseEventBody(value: unknown) {
  if (typeof value !== "string") return value;
  return parseJSON(value) ?? value;
}

function parseJSON(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

function shouldFocusPromptFromKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (event.target instanceof Element && isEditableTarget(event.target)) return false;
  if (document.querySelector("[role='dialog'], [role='menu'], [data-mantine-modal-root]")) return false;
  return true;
}

function isEditableTarget(target: Element) {
  const editable = target.closest("input, textarea, select, [contenteditable='true']");
  return Boolean(editable);
}

export function Root() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<App />} />
            <Route path="/admin" element={<RequireAdmin><Suspense fallback={<RouteLoader label="Loading admin..." />}><AdminPage /></Suspense></RequireAdmin>} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </AppErrorBoundary>
  );
}

function RouteLoader({ label }: { label: string }) {
  return (
    <Box className="boot-screen">
      <Loader />
      <Text c="dimmed">{label}</Text>
    </Box>
  );
}

function TurnstileWidget({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIDRef = useRef("");

  useEffect(() => {
    if (!siteKey || !containerRef.current) return;
    let cancelled = false;
    const renderWidget = () => {
      if (cancelled || !containerRef.current || !window.turnstile || widgetIDRef.current) return;
      widgetIDRef.current = window.turnstile.render(containerRef.current, {
        sitekey: siteKey,
        callback: (token: string) => onToken(token),
        "expired-callback": () => onToken(""),
        "error-callback": () => onToken(""),
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = renderWidget;
      document.head.append(script);
    }

    return () => {
      cancelled = true;
      if (widgetIDRef.current) {
        window.turnstile?.remove(widgetIDRef.current);
        widgetIDRef.current = "";
      }
    };
  }, [onToken, siteKey]);

  if (!siteKey) {
    return <Alert color="orange" title="Registration unavailable">Turnstile site key is not configured.</Alert>;
  }
  return <div ref={containerRef} />;
}
