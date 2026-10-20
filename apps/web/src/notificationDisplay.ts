import { ProjectResource } from "./api";
import { getSessionProjectInfo } from "./pending";
import { sessionKey } from "./sessionKeys";
import {
    NotificationHistoryItem,
    SessionProjectInfo,
} from "./store";

type NotificationKind = "idle" | "pi-approval";

const IDLE_TITLE_CONSTANT = " is idle";
const PI_APPROVAL_BODY = "Pi needs tool approval.";

export type NotificationDisplayContext = {
    sessionProjectIndex?: Record<string, SessionProjectInfo>;
    sessionTitles?: Record<string, string>;
    projectResources?: readonly ProjectResource[];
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
    const kind = notificationKind(item.sourceKey);
    const target = item.target;
    const sessionID = target?.sessionID?.trim() || "";
    if (!kind || !target || !sessionID) return stored;
    const sessionName = resolveLatestSessionName(sessionID, target.deviceId || "", context);
    if (!sessionName) return stored;
    const subject = [resolveProjectName(target.projectPath, context), sessionName].filter(Boolean).join(" / ");
    if (kind === "idle") return { title: `${subject}${IDLE_TITLE_CONSTANT}`, message: item.message };
    return { title: item.title, message: `${subject}: ${PI_APPROVAL_BODY}` };
}

// sourceKey 前缀由通知产生方固定写入：task: 为空闲完成通知，pi: 为 Pi 审批。
function notificationKind(sourceKey: string | undefined): NotificationKind | undefined {
    const value = sourceKey || "";
    if (value.startsWith("task:")) return "idle";
    if (value.startsWith("pi:")) return "pi-approval";
    return undefined;
}

// Pi 审批通知只在 Inbox 处理，不进入通知中心历史；Cloud 写入保留，用于触发推送。
export function isInboxInteractionNotification(item: Pick<NotificationHistoryItem, "sourceKey">): boolean {
    return notificationKind(item.sourceKey) === "pi-approval";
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
