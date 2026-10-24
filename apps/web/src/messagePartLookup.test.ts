import { describe, expect, it } from "vitest";
import { collectSessionMessages, extractThinkingDetail } from "./messagePartLookup";

const message = (id: string) => ({ info: { id }, parts: [] });

describe("collectSessionMessages device matching", () => {
  it("does not use another device suffix when a device is specified", () => {
    expect(collectSessionMessages({ "other:ses_1": [message("other")] }, [], "", "requested", "ses_1")).toEqual([]);
  });

  it("keeps suffix fallback when device is empty", () => {
    expect(collectSessionMessages({ "other:ses_1": [message("other")] }, [], "", "", "ses_1")).toEqual([message("other")]);
  });
});

describe("extractThinkingDetail", () => {
  it("returns visible reasoning text", () => {
    expect(extractThinkingDetail({ id: "part_1", type: "reasoning", text: "Check the cache." })).toEqual({ text: "Check the cache." });
  });

  it("rejects empty reasoning and non-reasoning parts", () => {
    expect(extractThinkingDetail({ id: "part_1", type: "reasoning", text: "   " })).toBeNull();
    expect(extractThinkingDetail({ id: "part_2", type: "text", text: "Visible answer" })).toBeNull();
  });
});
