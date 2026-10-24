// selectChatDeltaBase 选出下一个增量可以安全使用的基线消息 id。首选上一窗口的
// 最后一条消息；它不在当前窗口时，退回到上一窗口里仍然存在的最后一条。返回
// undefined 表示两个窗口没有共同消息，调用方必须退回 resync。
export function selectChatDeltaBase(previousIds: readonly string[], currentIds: ReadonlySet<string>, preferred: string): string | undefined {
    if (preferred && currentIds.has(preferred)) return preferred
    for (let index = previousIds.length - 1; index >= 0; index -= 1) {
        if (currentIds.has(previousIds[index])) return previousIds[index]
    }
    return undefined
}
