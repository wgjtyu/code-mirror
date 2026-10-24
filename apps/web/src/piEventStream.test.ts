import { describe, expect, it } from "vitest";
import { translatePiDirectEventForSession } from "./piEventStream";

// Pi 会话 id 就是原生 id（ADR-0131），直连帧不需要路由表翻译。
function frame(projectPath: string, sessionId: string) {
    return JSON.stringify({
        event: "pi",
        projectPath,
        body: { type: "chat.delta", sessionId, cwd: projectPath, epoch: "abcdefghijklmnop", sequence: 2, status: "idle", messages: [] },
    });
}

// piBody 断言帧被翻译成聊天载荷，并返回解析后的事件体。
function piBody(translated: ReturnType<typeof translatePiDirectEventForSession>): Record<string, unknown> {
    expect(translated).not.toBeNull();
    if (!translated || "reset" in translated) throw new Error("expected a chat payload");
    expect(translated.event).toBe("pi");
    return JSON.parse(translated.data).body;
}

describe("Pi direct event translation", () => {
    it("translates a frame for the subscribed session and drops cwd", () => {
        const body = piBody(translatePiDirectEventForSession("native_1", frame("/work/one", "native_1")));
        expect(body.sessionId).toBe("native_1");
        // 中继会清空事件体里的 cwd；直连翻译必须保持同样的公开形状。
        expect(body).not.toHaveProperty("cwd");
    });

    it("rejects frames that belong to another session", () => {
        expect(translatePiDirectEventForSession("native_1", frame("/work/one", "native_other"))).toBeNull();
    });

    it("leaves runtime reset frames to the subscription layer", () => {
        expect(translatePiDirectEventForSession("native_1", JSON.stringify({ event: "pi.reset" }))).toBeNull();
    });
});
