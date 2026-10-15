import { ProjectResource } from "./api";
import { getSessionProjectInfo } from "./pending";
import { sessionKey } from "./sessionKeys";
import {
    InboxHistoryItem,
    NotificationHistoryItem,
    NotificationTarget,
    PendingPermission,
    PendingQuestion,
    SessionProjectInfo,
} from "./store";

type NotificationKind = "idle" | "permission" | "question" | "pi-approval";

const IDLE_TITLE_CONSTANT = " is idle";
const PI_APPROVAL_BODY = "Pi needs tool approval.";
const DEFAULT_PERMISSION_LABEL = "Permission requested";
const DEFAULT_QUESTION_LABEL = "Question requested";

export type NotificationDisplayContext = {
    sessionProjectIndex?: Record<string, SessionProjectInfo>;
    sessionTitles?: Record<string, string>;
    projectResources?: readonly ProjectResource[];
    pendingPermissions?: readonly PendingPermission[];
    pendingQuestions?: readonly PendingQuestion[];
    inboxHistory?: readonly InboxHistoryItem[];
};

export type NotificationDisplayText = {
    title: string;
    message: string;
};

// 按条目类型用结构化数据现场拼装展示文本，不解析旧的标题或正文。
// 类型取自产生方写入的 sourceKey 前缀；会话名由 target.sessionID 解析，
// 项目名由 target.projectPath 解析，正文按类型使用常量或实时交互数据。
// 解析不到必需数据时返回冻结原文（旧会话不改）。
export function resolveNotificationDisplayText(
    item: Pick<NotificationHistoryItem, "title" | "message" | "target" | "sourceKey">,
    context: NotificationDisplayContext = {},
): NotificationDisplayText {
    const stored = { title: item.title, message: item.message };
    const kind = notificationKind(item.title, item.sourceKey);
    const target = item.target;
    const sessionID = target?.sessionID?.trim() || "";
    if (!kind || !target || !sessionID) return stored;
    const sessionName = resolveLatestSessionName(sessionID, target.deviceId || "", context);
    if (!sessionName) return stored;
    const subject = [resolveProjectName(target.projectPath, context), sessionName].filter(Boolean).join(" / ");
    if (kind === "idle") return { title: `${subject}${IDLE_TITLE_CONSTANT}`, message: item.message };
    if (kind === "pi-approval") return { title: item.title, message: `${subject}: ${PI_APPROVAL_BODY}` };
    const label = interactionBodyLabel(kind, target, context);
    if (!label) return stored;
    const body = kind === "permission" ? `${label} needs approval.` : `${label} needs your input.`;
    return { title: item.title, message: `${subject}: ${body}` };
}

// sourceKey 前缀由通知产生方固定写入：task: 为空闲完成通知，
// opencode: 为 opencode 审批或提问，pi: 为 Pi 审批。其余通知不拼装。
// 审批与提问共用 opencode: 前缀，用产生方固定的标题区分。
function notificationKind(title: string, sourceKey: string | undefined): NotificationKind | undefined {
    const value = sourceKey || "";
    if (value.startsWith("task:")) return "idle";
    if (value.startsWith("pi:")) return "pi-approval";
    if (value.startsWith("opencode:")) return title === "opencode needs input" ? "question" : "permission";
    return undefined;
}

// Inbox 交互通知（opencode 审批、opencode 提问、Pi 审批）只在 Inbox 处理，
// 不进入通知中心历史；Cloud 写入保留，用于触发推送（ADR-0089）。
export function isInboxInteractionNotification(item: Pick<NotificationHistoryItem, "title" | "sourceKey">): boolean {
    const kind = notificationKind(item.title, item.sourceKey);
    return kind === "permission" || kind === "question" || kind === "pi-approval";
}

function resolveLatestSessionName(
    sessionID: string,
    deviceId: string,
    context: NotificationDisplayContext,
): string {
    const indexedTitle = getSessionProjectInfo(context.sessionProjectIndex || {}, sessionID, deviceId)?.title?.trim();
    if (indexedTitle) return indexedTitle;
    const titles = context.sessionTitles;
    if (!titles) return "";
    const scopedTitle = deviceId ? titles[sessionKey(deviceId, sessionID)]?.trim() : "";
    if (scopedTitle) return scopedTitle;
    return titles[sessionID]?.trim() || "";
}

// 项目名解析顺序与通知产生方一致：项目资源标题优先，否则取路径 basename。
function resolveProjectName(
    projectPath: string | undefined,
    context: NotificationDisplayContext,
): string {
    const path = projectPath?.trim() || "";
    if (!path) return "";
    const resourceTitle = context.projectResources
        ?.find((resource) => resource.directory === path)
        ?.title?.trim();
    if (resourceTitle) return resourceTitle;
    return path.split("/").filter(Boolean).pop() || path;
}

// 审批与提问的正文标签来自实时数据：待处理条目或 Inbox 历史。
// 范围先按设备+会话过滤，再用 messageID 和项目路径消歧；无法唯一确定时
// 返回空字符串，由调用方保留冻结原文。
function interactionBodyLabel(
    kind: "permission" | "question",
    target: NotificationTarget,
    context: NotificationDisplayContext,
): string {
    const deviceId = target.deviceId || "";
    const sessionID = target.sessionID || "";
    if (!deviceId || !sessionID) return "";
    const pendingLabel = kind === "permission"
        ? selectUniqueLabel(pendingPermissionCandidates(context.pendingPermissions, deviceId, sessionID), target)
        : selectUniqueLabel(pendingQuestionCandidates(context.pendingQuestions, deviceId, sessionID), target);
    if (pendingLabel) return pendingLabel;
    const historyLabel = kind === "permission"
        ? selectUniqueLabel(historyPermissionCandidates(context.inboxHistory, deviceId, sessionID), target)
        : selectUniqueLabel(historyQuestionCandidates(context.inboxHistory, deviceId, sessionID), target);
    return historyLabel;
}

type InteractionCandidate = {
    messageID: string;
    projectPath: string;
    label: string;
};

function pendingPermissionCandidates(
    permissions: readonly PendingPermission[] | undefined,
    deviceId: string,
    sessionID: string,
): InteractionCandidate[] {
    return (permissions || [])
        .filter((permission) => permission.deviceId === deviceId && permission.sessionID === sessionID)
        .map(permissionCandidate);
}

function historyPermissionCandidates(
    history: readonly InboxHistoryItem[] | undefined,
    deviceId: string,
    sessionID: string,
): InteractionCandidate[] {
    return (history || []).flatMap((entry) => (
        entry.kind === "permission"
            && entry.item.deviceId === deviceId
            && entry.item.sessionID === sessionID
            ? [permissionCandidate(entry.item)]
            : []
    ));
}

function permissionCandidate(permission: PendingPermission): InteractionCandidate {
    return {
        messageID: (permission.messageID || "").trim(),
        projectPath: (permission.projectPath || "").trim(),
        label: permission.title || permission.type || DEFAULT_PERMISSION_LABEL,
    };
}

function pendingQuestionCandidates(
    questions: readonly PendingQuestion[] | undefined,
    deviceId: string,
    sessionID: string,
): InteractionCandidate[] {
    return (questions || [])
        .filter((question) => question.deviceId === deviceId && question.sessionID === sessionID)
        .map(questionCandidate);
}

function historyQuestionCandidates(
    history: readonly InboxHistoryItem[] | undefined,
    deviceId: string,
    sessionID: string,
): InteractionCandidate[] {
    return (history || []).flatMap((entry) => (
        entry.kind === "question"
            && entry.item.deviceId === deviceId
            && entry.item.sessionID === sessionID
            ? [questionCandidate(entry.item)]
            : []
    ));
}

function questionCandidate(question: PendingQuestion): InteractionCandidate {
    return {
        messageID: (question.tool?.messageID || "").trim(),
        projectPath: (question.projectPath || "").trim(),
        label: question.questions[0]?.header || DEFAULT_QUESTION_LABEL,
    };
}

function selectUniqueLabel(candidates: InteractionCandidate[], target: NotificationTarget): string {
    const messageID = target.messageID?.trim() || "";
    const messageMatches = messageID
        ? candidates.filter((candidate) => candidate.messageID === messageID)
        : candidates;
    const scoped = messageMatches.length > 0 ? messageMatches : candidates;
    const projectPath = target.projectPath?.trim() || "";
    const projectMatches = projectPath
        ? scoped.filter((candidate) => candidate.projectPath === projectPath)
        : scoped;
    const matches = projectMatches.length > 0 ? projectMatches : scoped;
    return matches.length === 1 ? matches[0].label : "";
}
