import type { PersistStorage, StorageValue } from "zustand/middleware";
import { createIndexedDbStorage, registerPersistedStateSerializer } from "./indexedDbStorage";

// 合并窗口：首个写入启动计时器，窗口内的后续写入只替换待写状态。
// zustand persist 每次 set 都会交出一份新的持久化快照；立即 JSON.stringify
// 会让流式输出与输入草稿的每次更新都付出全量序列化代价（状态可达数百 KB）。
// 固定窗口既避免每个 token 序列化一次，也不会因持续更新而无限推迟落盘。
export const DEFERRED_PERSIST_FLUSH_DELAY_MS = 1000;

export function createDeferredPersistedStorage<S>(): PersistStorage<S> {
    const base = createIndexedDbStorage();
    let pendingName = "";
    let pendingValue: StorageValue<S> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let writeChain: Promise<void> = Promise.resolve();

    function serializePending(): Promise<void> {
        const name = pendingName;
        const value = pendingValue;
        pendingName = "";
        pendingValue = undefined;
        if (!name || !value) return writeChain;
        let serialized = "";
        try {
            serialized = JSON.stringify(value);
        } catch {
            // 无法序列化的状态不能阻塞后续写入。
            return writeChain;
        }
        writeChain = writeChain
            .then(async () => {
                await base.setItem(name, serialized);
            })
            .catch(() => undefined);
        return writeChain;
    }

    function scheduleFlush() {
        if (flushTimer !== undefined) return;
        flushTimer = setTimeout(() => {
            flushTimer = undefined;
            void serializePending();
        }, DEFERRED_PERSIST_FLUSH_DELAY_MS);
    }

    async function flush(): Promise<void> {
        if (flushTimer !== undefined) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
        }
        await serializePending();
    }

    // 清除或删除流程必须在墓碑写入前等到这一份快照落盘，否则延迟写入会把
    // 已清除的数据重新写回。
    registerPersistedStateSerializer(flush);
    if (typeof window !== "undefined" && typeof document !== "undefined") {
        // 页面隐藏或卸载时尽力落盘，缩小合并窗口带来的丢失范围。
        window.addEventListener("pagehide", () => {
            void flush();
        });
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") void flush();
        });
    }

    return {
        getItem: async (name) => {
            const serialized = await base.getItem(name);
            if (!serialized) return null;
            try {
                return JSON.parse(serialized) as StorageValue<S>;
            } catch {
                return null;
            }
        },
        setItem: (name, value) => {
            pendingName = name;
            // 浅拷贝只隔离顶层键；嵌套值按现有约定保持不可变引用。
            pendingValue = { ...value };
            scheduleFlush();
        },
        removeItem: (name) => {
            if (pendingName === name) {
                pendingName = "";
                pendingValue = undefined;
                if (flushTimer !== undefined) {
                    clearTimeout(flushTimer);
                    flushTimer = undefined;
                }
            }
            writeChain = writeChain
                .then(async () => {
                    await base.removeItem(name);
                })
                .catch(() => undefined);
            return writeChain;
        },
    };
}
