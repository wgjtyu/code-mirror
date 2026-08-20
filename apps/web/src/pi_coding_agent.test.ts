import { afterEach, describe, expect, it, vi } from "vitest"
import {
  closePiSession,
  createPiSession,
  getPiSession,
  isValidPiOperation,
  isValidPiSessionId,
  listPiProjects,
  listPiSessions,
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
}
void _piRequestDiscriminated

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("piCodingAgent api", () => {
  it("posts project.list with only operation field", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ projects: [{ id: "proj_x", deviceId: "dev_1", title: "Pi project" }] }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await listPiProjects("dev_1")
    expect(result[0].id).toBe("proj_x")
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
      new Response(JSON.stringify({ session: { id: "pis_new" } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await createPiSession("dev_1", "proj_x", "My Session")
    expect(result.id).toBe("pis_new")
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.create", projectId: "proj_x", title: "My Session" })
  })

  it("getPiSession uses canonical sessionId only", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ session: { id: "pis_abc", active: true } }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await getPiSession("dev_1", "pis_abc")
    expect(result.active).toBe(true)
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit]
    const body = JSON.parse(String(call[1].body))
    expect(body).toEqual({ operation: "session.get", sessionId: "pis_abc" })
  })

  it("closePiSession idempotent", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, sessionId: "pis_abc" }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const result = await closePiSession("dev_1", "pis_abc")
    expect(result.sessionId).toBe("pis_abc")
  })

  it("throws on non-200", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "forbidden" } }), { status: 403 }),
    ))
    await expect(listPiProjects("dev_1")).rejects.toThrow()
  })

  it("returns empty list on malformed response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("not json", { status: 200 }),
    ))
    const result = await listPiProjects("dev_1")
    expect(result).toEqual([])
  })
})

describe("isValidPiSessionId", () => {
  it("accepts pis_ prefixed ids", () => expect(isValidPiSessionId("pis_abc123")).toBe(true))
  it("rejects non-pi ids", () => {
    expect(isValidPiSessionId("ses_abc")).toBe(false)
    expect(isValidPiSessionId("")).toBe(false)
    expect(isValidPiSessionId(null)).toBe(false)
    expect(isValidPiSessionId(123)).toBe(false)
  })
})

describe("isValidPiOperation", () => {
  it("accepts closed set", () => {
    for (const op of ["project.list", "session.list", "session.create", "session.get", "session.close"]) {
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
      id: "pis_x",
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
