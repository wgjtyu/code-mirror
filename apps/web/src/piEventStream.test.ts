import { beforeEach, describe, expect, it } from "vitest";
import { translatePiDirectEvent, translatePiDirectEventForSession } from "./piEventStream";
import { useWebStore } from "./store";

// 直连帧的 projectPath 与路由表目录只做字符串比较，两者不一致时严格反查会失败。
// 订阅已限定设备与会话，因此兜底翻译必须继续投递本会话的正文。
function frame(projectPath: string, nativeId: string) {
    return JSON.stringify({
        event: "pi",
        projectPath,
        body: { type: "chat.delta", sessionId: nativeId, cwd: projectPath, epoch: "abcdefghijklmnop", sequence: 2, status: "idle", messages: [] },
    });
}

// piBody 断言帧被翻译成聊天载荷，并返回解析后的事件体。
function piBody(translated: ReturnType<typeof translatePiDirectEvent>): Record<string, unknown> {
    expect(translated).not.toBeNull();
    if (!translated || "reset" in translated) throw new Error("expected a chat payload");
    expect(translated.event).toBe("pi");
    return JSON.parse(translated.data).body;
}

describe("Pi direct event translation", () => {
    beforeEach(() => {
        useWebStore.getState().resetWorkspaceState();
        useWebStore.setState({ currentUserId: "user-a" });
        useWebStore.getState().rememberPiRouting("dev_1", [
            { id: "pis_1", nativeId: "native_1", directory: "/work/one", projectId: "proj_1" },
        ]);
    });

    it("translates a direct frame whose project path matches the route", () => {
        expect(piBody(translatePiDirectEvent("dev_1", frame("/work/one", "native_1"))).sessionId).toBe("pis_1");
    });

    it("keeps a session's own frames when only the project path string differs", () => {
        const raw = frame("/work/one/", "native_1");
        expect(translatePiDirectEvent("dev_1", raw)).toBeNull();
        const body = piBody(translatePiDirectEventForSession("dev_1", "pis_1", raw));
        expect(body.sessionId).toBe("pis_1");
        // 中继会清空事件体里的 cwd；兜底翻译必须保持同样的公开形状。
        expect(body).not.toHaveProperty("cwd");
    });

    it("does not silently drop a session when two routes share one native id", () => {
        // 同一目录被两条项目记录引用时，原生 id 会命中两条路由。
        useWebStore.getState().rememberPiRouting("dev_1", [
            { id: "pis_2", nativeId: "native_1", directory: "/work/one", projectId: "proj_2" },
        ]);
        const raw = frame("/work/one", "native_1");
        // 严格反查因为原生 id 命中两条路由而放弃。
        expect(translatePiDirectEvent("dev_1", raw)).toBeNull();
        // 订阅范围兜底只投给被订阅的会话。
        expect(piBody(translatePiDirectEventForSession("dev_1", "pis_1", raw)).sessionId).toBe("pis_1");
        expect(piBody(translatePiDirectEventForSession("dev_1", "pis_2", raw)).sessionId).toBe("pis_2");
    });

    it("rejects frames that belong to another native session", () => {
        expect(translatePiDirectEventForSession("dev_1", "pis_1", frame("/work/one", "native_other"))).toBeNull();
    });
});
