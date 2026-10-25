// 直连诊断日志的接收端在 api.ts 里注册。directTransport 不能静态依赖 api.ts：
// api.ts 已经依赖 directTransport，再反向导入会形成循环。注册式接口把这个依赖
// 变成单向的，也让单元测试可以注入一个只记内存的 sink。
export type DirectDiagnosticLevel = "info" | "warn";
export type DirectDiagnosticSink = (
    level: DirectDiagnosticLevel,
    message: string,
    extra: Record<string, unknown>,
) => void;

let sink: DirectDiagnosticSink | undefined;

export function setDirectDiagnosticSink(next: DirectDiagnosticSink | undefined) {
    sink = next;
}

// emitDirectDiagnostic 在没有注册 sink 时静默丢弃，例如单元测试或 api.ts 被
// mock 的场景。诊断永远不能影响直连本身的建立和关闭。
export function emitDirectDiagnostic(
    level: DirectDiagnosticLevel,
    message: string,
    extra: Record<string, unknown>,
) {
    if (!sink) return;
    try {
        sink(level, message, extra);
    } catch {
        // 诊断失败不能影响直连本身。
    }
}
