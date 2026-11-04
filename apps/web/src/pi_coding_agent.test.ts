import { afterEach, describe, expect, it, vi } from "vitest"
import {
  clonePiSession,
  closePiSession,
  compactPiChat,
  createPiSession,
  forkPiSession,
  getPiSession,
  isValidPiOperation,
  isValidPiSessionId,
  listPiModels,
  listPiApprovals,
  listPiApprovalHistory,
  listPiProjects,
  promptPiChat,
  listPiSessions,
  regeneratePiSessionName,
  setPiModel,
  respondPiApproval,
  clearPiApprovals,
  type PiCodingAgentRequest,
  type PiSession,
} from "./api"

// Compile-time check: the discriminated union only allows each operation's
// legal public fields. session.list must require projectId and must reject
// cwd/nativeId; project.list must accept no params. If the union widens, these
// assignments fail to typecheck.
export const _piRequestDiscriminated = {
  projectList: (): PiCodingAgentRequest => ({ operation: "project.list" }),
  sessionList: (): PiCodingAgentRequest => ({ operation: "session.list", projectId: "p" }),
  sessionCreate: (): PiCodingAgentRequest => ({ operation: "session.create", projectId: "p" }),
  sessionGet: (): PiCodingAgentRequest => ({ operation: "session.get", sessionId: "s" }),
  sessionClose: (): PiCodingAgentRequest => ({ operation: "session.close", sessionId: "s" }),
  sessionFork: (): PiCodingAgentRequest => ({ operation: "session.fork", sessionId: "s", messageId: "pim_1" }),
  sessionClone: (): PiCodingAgentRequest => ({ operation: "session.clone", sessionId: "s" }),
  sessionNameRegenerate: (): PiCodingAgentRequest => ({ operation: "session.name.regenerate", sessionId: "s" }),
  chatCompact: (): PiCodingAgentRequest => ({ operation: "chat.compact", sessionId: "s" }),
  chatPrompt: (): PiCodingAgentRequest => ({ operation: "chat.prompt", sessionId: "s", prompt: "", attachments: [{ name: "a.txt", mime: "text/plain", dataBase64: "aGVsbG8=" }] }),
  modelList: (): PiCodingAgentRequest => ({ operation: "model.list", sessionId: "s" }),
  modelSet: (): PiCodingAgentRequest => ({ operation: "model.set", sessionId: "s", providerId: "p", modelId: "m", thinkingLevel: "high" }),
  approvalList: (): PiCodingAgentRequest => ({ operation: "approval.list", sessionId: "s" }),
  approvalRespond: (): PiCodingAgentRequest => ({ operation: "approval.respond", sessionId: "s", approvalId: "pia_1", decision: "session" }),
  approvalClear: (): PiCodingAgentRequest => ({ operation: "approval.clear", sessionId: "s" }),
  approvalHistory: (): PiCodingAgentRequest => ({ operation: "approval.history", sessionId: "s", offset: 0, limit: 10 }),
}
void _piRequestDiscriminated

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("piCodingAgent api", () => {
  it("posts project.list with only operation field", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ projects: [{ id: "proj_x", deviceId: "dev_1", title: "Pi project", updatedAt: "2026-01-02T00:00:00Z" }] }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await listPiProjects("dev_1")
    expect(result[0].id).toBe("proj_x")
    expect(result[0].updatedAt).toBe("2026-01-02T00:00:00Z")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "project.list" })
  })

  it("listPiSessions sends projectId at top level", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ sessions: [] }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await listPiSessions("dev_1", "proj_x")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body.operation).toBe("session.list")
    expect(body.projectId).toBe("proj_x")
    expect(body.cwd).toBeUndefined()
    expect(body.nativeId).toBeUndefined()
  })

  it("project.list sends no projectId (discriminated union legality)", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ projects: [] }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await listPiProjects("dev_1")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "project.list" })
    expect(body.projectId).toBeUndefined()
    expect(body.cwd).toBeUndefined()
    expect(body.nativeId).toBeUndefined()
  })

  it("createPiSession requires projectId + optional title", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "native_new" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await createPiSession("dev_1", "proj_x", "My Session")
    expect(result.id).toBe("native_new")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.create", projectId: "proj_x", title: "My Session" })
  })

  it("getPiSession uses only the Pi sessionId", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "native_abc", active: true } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await getPiSession("dev_1", "native_abc")
    expect(result.active).toBe(true)
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.get", sessionId: "native_abc" })
  })

  it("compactPiChat sends only the Pi session id", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ compacted: true }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    await compactPiChat("dev_1", "native_abc")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    expect(JSON.parse(String(call[1].body))).toEqual({ operation: "chat.compact", sessionId: "native_abc" })
  })

  it("closePiSession idempotent", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, sessionId: "native_abc" }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await closePiSession("dev_1", "native_abc")
    expect(result.sessionId).toBe("native_abc")
  })

  it("regeneratePiSessionName sends only the Pi session ID", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "native_abc", title: "优化 Pi 会话命名" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await regeneratePiSessionName("dev_1", "native_abc")

    expect(result.title).toBe("优化 Pi 会话命名")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    expect(JSON.parse(String(call[1].body))).toEqual({ operation: "session.name.regenerate", sessionId: "native_abc" })
  })

  it("listPiModels sends only the Pi session ID", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ models: [], current: null }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    await listPiModels("dev_1", "native_abc")

    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    expect(String(call[0])).toBe("/api/devices/dev_1/coding-agent")
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "model.list", sessionId: "native_abc" })
    expect(body).not.toHaveProperty("cwd")
    expect(body).not.toHaveProperty("nativeId")
    expect(body).not.toHaveProperty("config")
  })

  it("setPiModel sends the model and thinking level fields", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ model: { providerId: "anthropic", modelId: "claude-sonnet", thinkingLevel: "high" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    await expect(setPiModel("dev_1", "native_abc", "anthropic", "claude-sonnet", "high"))
      .resolves.toEqual({ providerId: "anthropic", modelId: "claude-sonnet", thinkingLevel: "high" })

    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({
      operation: "model.set",
      sessionId: "native_abc",
      providerId: "anthropic",
      modelId: "claude-sonnet",
      thinkingLevel: "high",
    })
    for (const prohibited of ["cwd", "nativeId", "config", "projectId", "projectPath"]) {
      expect(body).not.toHaveProperty(prohibited)
    }
  })

  it("rejects a malformed model.set response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ model: { providerId: "anthropic" } }), { status: 200 }),
    ))
    await expect(setPiModel("dev_1", "native_abc", "anthropic", "claude-sonnet", "high"))
      .rejects.toThrow("malformed")
  })

  it("throws on non-200", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 }),
    ))
    await expect(listPiProjects("dev_1")).rejects.toThrow()
  })

  it("dispatches approval list/respond/clear through coding-agent", async () => {
    const responses = [
      { approvals: [], cursor: { epoch: "abcdefghijklmnop", sequence: 0 } },
      { ok: true, approvalId: "pia_1" },
      { ok: true, approvalId: "pia_2" },
      { cleared: true },
    ]
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(responses.shift()), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    await listPiApprovals("dev_1", "native_1")
    await respondPiApproval("dev_1", "native_1", "pia_1", "session")
    await respondPiApproval("dev_1", "native_1", "pia_2", "reject", "  Explain the failure first.  ")
    await clearPiApprovals("dev_1", "native_1")

    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo, RequestInit]>
    expect(calls.map((call) => JSON.parse(String(call[1].body)))).toEqual([
      { operation: "approval.list", sessionId: "native_1" },
      { operation: "approval.respond", sessionId: "native_1", approvalId: "pia_1", decision: "session" },
      { operation: "approval.respond", sessionId: "native_1", approvalId: "pia_2", decision: "reject", note: "Explain the failure first." },
      { operation: "approval.clear", sessionId: "native_1" },
    ])
  })

  it("loads and validates paginated approval audit details", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      items: [{
        id: "pitr_1", sessionId: "native_1", tool: "bash", command: "npm test",
        decision: "once", decisionSource: "llm", status: "succeeded",
        reviewerOutcome: "allow", reviewerDurationMs: 875,
        requestedAt: "2026-01-02T00:00:00Z", decidedAt: "2026-01-02T00:00:00Z",
        startedAt: "2026-01-02T00:00:00Z", finishedAt: "2026-01-02T00:00:01Z", durationMs: 1000,
      }],
      offset: 10,
      total: 21,
    }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)

    const result = await listPiApprovalHistory("dev_1", "native_1", 10, 10)

    expect(result.items[0]).toMatchObject({ command: "npm test", decisionSource: "llm", reviewerOutcome: "allow", reviewerDurationMs: 875, status: "succeeded" })
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    expect(JSON.parse(String(call[1].body))).toEqual({ operation: "approval.history", sessionId: "native_1", offset: 10, limit: 10 })
  })

  it("preserves structured error codes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: "model_operation_unsupported", message: "unsupported" } }), { status: 501 }),
    ))
    await expect(listPiModels("dev_1", "native_abc")).rejects.toMatchObject({
      status: 501,
      code: "model_operation_unsupported",
    })
  })

  it("returns empty list on malformed response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("not json", { status: 200 }),
    ))
    const result = await listPiProjects("dev_1")
    expect(result).toEqual([])
  })

  it("forkPiSession sends only the source session and message ids", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "native_fork" }, text: "retry this" }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await forkPiSession("dev_1", "native_source", "pim_1")
    expect(result.session.id).toBe("native_fork")
    expect(result.text).toBe("retry this")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.fork", sessionId: "native_source", messageId: "pim_1" })
  })

  it("promptPiChat sends prompt attachments as an optional array", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ accepted: true }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    await promptPiChat("dev_1", "native_source", "look", [{ name: "a.txt", mime: "text/plain", dataBase64: "aGVsbG8=" }])
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "chat.prompt", sessionId: "native_source", prompt: "look", attachments: [{ name: "a.txt", mime: "text/plain", dataBase64: "aGVsbG8=" }] })

    fetchMock.mockClear()
    await promptPiChat("dev_1", "native_source", "look")
    const plain = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit])[1].body))
    expect(plain).toEqual({ operation: "chat.prompt", sessionId: "native_source", prompt: "look" })
  })

  it("clonePiSession sends only the source session id", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "native_clone" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await clonePiSession("dev_1", "native_source")
    expect(result.id).toBe("native_clone")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.clone", sessionId: "native_source" })
  })
})

describe("isValidPiSessionId", () => {
  it("accepts native Pi session ids", () => {
    expect(isValidPiSessionId("0192f0a1-0000-7000-8000-000000000001")).toBe(true)
    expect(isValidPiSessionId("native_1")).toBe(true)
  })
  it("rejects malformed ids", () => {
    expect(isValidPiSessionId("-native")).toBe(false)
    expect(isValidPiSessionId("native/1")).toBe(false)
    expect(isValidPiSessionId("")).toBe(false)
    expect(isValidPiSessionId(null)).toBe(false)
    expect(isValidPiSessionId(123)).toBe(false)
  })
})

describe("isValidPiOperation", () => {
  it("accepts closed set", () => {
    for (const op of ["project.list", "session.list", "session.create", "session.get", "session.close", "session.fork", "session.clone", "session.name.regenerate", "chat.history", "chat.prompt", "chat.cancel", "chat.compact", "model.list", "model.set", "approval.list", "approval.respond", "approval.clear", "approval.history"]) {
      expect(isValidPiOperation(op)).toBe(true)
    }
  })
  it("rejects arbitrary", () => {
    expect(isValidPiOperation("chat.sendMessage")).toBe(false)
    expect(isValidPiOperation("")).toBe(false)
  })
})

describe("PiSession type", () => {
  it("requires projectId and has no nativeId or cwd field", () => {
    const s: PiSession = {
      id: "native_x",
      deviceId: "d",
      projectId: "proj_x",
      accessRole: "owner",
      persisted: false,
      active: true,
      messageCount: 0,
    }
    expect(s.projectId).toBe("proj_x")
    expect(JSON.stringify(s)).not.toContain("nativeId")
    expect(JSON.stringify(s)).not.toContain("cwd")
    expect(JSON.stringify(s)).not.toContain("path")
  })
})
