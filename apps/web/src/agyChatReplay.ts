import { replayAgyChat } from "./api";
import { getAgyChatCheckpoint } from "./piChatCache";
import { parsePiChatReplacement, type PiChatReplacement } from "./piEvent";
import { subscribePiSessionActivity } from "./piSessionActivity";

const idleChecks = new Set<(userId: string, deviceId: string, sessionId: string) => void>();

export function checkAgyChatCompletion(userId: string, deviceId: string, sessionId: string) {
    for (const check of idleChecks) check(userId, deviceId, sessionId);
}

export function createAgyChatReplay({ userId, deviceId, sessionId, current, apply, loadHistory, onSyncing }: {
    userId: string;
    deviceId: string;
    sessionId: string;
    current: () => boolean;
    apply: (event: PiChatReplacement) => boolean;
    loadHistory: () => void;
    onSyncing?: (syncing: boolean) => void;
}) {
    const controller = new AbortController();
    const checkpoint = () => getAgyChatCheckpoint(userId, deviceId, sessionId);
    let buffered: PiChatReplacement[] = [];
    let active = false;
    let rerun = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let finalCheck: ReturnType<typeof setTimeout> | undefined;
    let delay = 250;
    const isCurrent = () => !controller.signal.aborted && current();

    const drain = () => {
        let base = checkpoint();
        if (!base) return;
        buffered = buffered.filter((event) => event.epoch !== base!.epoch || event.eventId! > base!.eventId);
        while (isCurrent()) {
            const next = buffered.findIndex((event) => event.epoch === base!.epoch && event.prevEventId === base!.eventId);
            if (next < 0 || !apply(buffered[next])) return;
            buffered.splice(next, 1);
            base = checkpoint();
            if (!base) return;
        }
    };

    const resume = () => {
        const base = checkpoint();
        if (!base || !isCurrent()) return false;
        if (active) {
            rerun = true;
            return true;
        }
        if (retry !== undefined) clearTimeout(retry);
        retry = undefined;
        active = true;
        onSyncing?.(true);
        void (async () => {
            let needsHistory = false;
            const fallBack = () => {
                needsHistory = true;
                buffered = [];
                loadHistory();
            };
            try {
                const page = await replayAgyChat(deviceId, sessionId, { epoch: base.epoch, eventId: base.eventId }, { signal: controller.signal });
                if (!isCurrent()) return;
                const now = checkpoint();
                if (!now || now.epoch !== base.epoch) return;
                if (!page.available) {
                    // 实时流可能已追上旧请求。只在缺口仍存在时重新建立历史基线。
                    if (now.eventId === base.eventId) {
                        fallBack();
                    } else rerun = true;
                    return;
                }
                let expected = base.eventId;
                for (const raw of page.events) {
                    if (!isCurrent()) return;
                    const event = parsePiChatReplacement(JSON.stringify(raw));
                    if (!event || event.type !== "chat.patch" || event.sessionId !== sessionId || event.epoch !== base.epoch || event.prevEventId !== expected) {
                        throw new Error("invalid chat replay page");
                    }
                    expected = event.eventId!;
                    const latest = checkpoint();
                    if (latest?.epoch !== base.epoch) return;
                    if (expected > latest.eventId && !apply(event)) {
                        fallBack();
                        return;
                    }
                }
                drain();
                if (page.more && expected === base.eventId) throw new Error("empty chat replay page");
                if (buffered.length > 0 && expected === base.eventId) {
                    // 会话换代时旧页不能解释新帧，改走新基线。
                    fallBack();
                    return;
                }
                if (page.more || buffered.length > 0) rerun = true;
                delay = 250;
            } catch {
                if (isCurrent()) {
                    retry = setTimeout(() => { retry = undefined; resume(); }, delay);
                    delay = Math.min(delay * 2, 2000);
                }
            } finally {
                active = false;
                const again = rerun;
                rerun = false;
                if (!isCurrent() || retry !== undefined || needsHistory) return;
                if (again) resume();
                else onSyncing?.(false);
            }
        })();
        return true;
    };

    const scheduleFinalCheck = (isMissing: () => boolean) => {
        if (finalCheck !== undefined) clearTimeout(finalCheck);
        // 账号流可能先于正文到达。给实时流留出到达时间，仅缺少完成帧时续传。
        finalCheck = setTimeout(() => { if (isCurrent() && isMissing()) resume(); }, 500);
    };
    const activity = subscribePiSessionActivity((event) => {
        if (event.userId !== userId || event.deviceId !== deviceId || event.reset || event.sessionId !== sessionId || event.status !== "idle" || !checkpoint()) return;
        const sequence = event.sequence;
        if (sequence === undefined) return;
        scheduleFinalCheck(() => {
            const base = checkpoint();
            return Boolean(base && (base.epoch !== event.epoch || base.sequence < sequence));
        });
    });
    const idleCheck = (user: string, device: string, session: string) => {
        if (user === userId && device === deviceId && session === sessionId && checkpoint()?.status === "busy") {
            scheduleFinalCheck(() => checkpoint()?.status === "busy");
        }
    };
    idleChecks.add(idleCheck);

    return {
        resume,
        offer(event: PiChatReplacement) {
            if (!isCurrent()) return;
            const base = checkpoint();
            if (base?.epoch === event.epoch && event.eventId! <= base.eventId) return;
            if (base?.epoch === event.epoch && event.prevEventId === base.eventId && apply(event)) {
                drain();
                return;
            }
            if (buffered.length >= 16) buffered = [];
            if (!buffered.some((entry) => entry.epoch === event.epoch && entry.eventId === event.eventId)) buffered.push(event);
            if (base) {
                if (!active && retry === undefined) resume();
            } else loadHistory();
        },
        afterHistory() {
            drain();
            if (buffered.length > 0) resume();
        },
        close() {
            controller.abort();
            activity();
            idleChecks.delete(idleCheck);
            if (retry !== undefined) clearTimeout(retry);
            if (finalCheck !== undefined) clearTimeout(finalCheck);
            buffered = [];
        },
    };
}
