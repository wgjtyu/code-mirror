import { afterEach, describe, expect, it, vi } from "vitest";
import { interactionEventsURL, notificationEventsURL, reportPushActivity, upsertPushSubscription } from "./api";

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe("push client identity plumbing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds the client id to the event stream urls", () => {
    expect(notificationEventsURL("client_1")).toBe("/api/notifications/events?clientId=client_1");
    expect(interactionEventsURL("client_1")).toBe("/api/interactions/events?clientId=client_1");
  });

  it("keeps the event stream urls unchanged without a client id", () => {
    expect(notificationEventsURL()).toBe("/api/notifications/events");
    expect(interactionEventsURL()).toBe("/api/interactions/events");
  });

  it("sends the client id when registering a subscription", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await upsertPushSubscription(
      { endpoint: "https://push.example.com/sub/1", expirationTime: null, keys: { p256dh: "a", auth: "b" } },
      "client_1",
    );

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.clientId).toBe("client_1");
    expect(body.endpoint).toBe("https://push.example.com/sub/1");
  });

  it("omits the client id for clients that do not send one", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await upsertPushSubscription({
      endpoint: "https://push.example.com/sub/1",
      expirationTime: null,
      keys: { p256dh: "a", auth: "b" },
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.clientId).toBeUndefined();
  });

  it("sends the client id with the activity acknowledgement", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await reportPushActivity("https://push.example.com/sub/1", { clientID: "client_1" });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.clientId).toBe("client_1");
    expect(body.endpoint).toBe("https://push.example.com/sub/1");
  });
});
