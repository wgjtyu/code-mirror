import { getSessionProjectInfo } from "./pending";
import { sessionKey } from "./sessionKeys";
import { NotificationHistoryItem, SessionProjectInfo } from "./store";

const IDLE_TITLE_SUFFIX = " is idle";
const SUBJECT_SEPARATOR = " / ";
const MESSAGE_SEPARATOR = ": ";

export type NotificationDisplayContext = {
    sessionProjectIndex?: Record<string, SessionProjectInfo>;
    sessionTitles?: Record<string, string>;
};

export type NotificationDisplayText = {
    title: string;
    message: string;
};

// 通知文本在产生时会冻结当时的会话名。展示层按 target.sessionID 重新解析
// 最新会话名，只替换文本中的会话名片段，项目名与正文等其余部分保持原样。
// 无法解析到最新名称（会话已删除或尚未同步）时保留原文。
export function resolveNotificationDisplayText(
    item: Pick<NotificationHistoryItem, "title" | "message" | "target">,
    context: NotificationDisplayContext,
): NotificationDisplayText {
    const sessionID = item.target?.sessionID?.trim() || "";
    if (!sessionID) return { title: item.title, message: item.message };
    const sessionName = resolveLatestSessionName(sessionID, item.target?.deviceId || "", context);
    if (!sessionName) return { title: item.title, message: item.message };
    return {
        title: replaceIdleTitleSessionName(item.title, sessionName),
        message: replaceMessageSessionName(item.message, sessionName),
    };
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

// 空闲通知标题格式为 `[项目名 / ]会话名 is idle`。项目名是路径 basename，
// 不含 " / "，因此第一个 " / " 之后即会话名片段。
function replaceIdleTitleSessionName(title: string, sessionName: string): string {
    if (!title.endsWith(IDLE_TITLE_SUFFIX)) return title;
    const subject = title.slice(0, title.length - IDLE_TITLE_SUFFIX.length);
    const separatorIndex = subject.indexOf(SUBJECT_SEPARATOR);
    const prefix = separatorIndex >= 0 ? subject.slice(0, separatorIndex + SUBJECT_SEPARATOR.length) : "";
    const oldSessionName = separatorIndex >= 0 ? subject.slice(separatorIndex + SUBJECT_SEPARATOR.length) : subject;
    if (!oldSessionName || oldSessionName === sessionName) return title;
    return `${prefix}${sessionName}${IDLE_TITLE_SUFFIX}`;
}

// 交互通知正文格式为 `[项目名 / ]会话名: 正文`。先在第一个 ": " 处切出
// subject，再按 " / " 切出会话名片段进行替换。
function replaceMessageSessionName(message: string, sessionName: string): string {
    if (!message) return message;
    const splitIndex = message.indexOf(MESSAGE_SEPARATOR);
    if (splitIndex < 0) return message;
    const subject = message.slice(0, splitIndex);
    const rest = message.slice(splitIndex);
    const separatorIndex = subject.indexOf(SUBJECT_SEPARATOR);
    const prefix = separatorIndex >= 0 ? subject.slice(0, separatorIndex + SUBJECT_SEPARATOR.length) : "";
    const oldSessionName = separatorIndex >= 0 ? subject.slice(separatorIndex + SUBJECT_SEPARATOR.length) : subject;
    if (!oldSessionName || oldSessionName === sessionName) return message;
    return `${prefix}${sessionName}${rest}`;
}
