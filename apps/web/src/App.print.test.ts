import { describe, expect, it } from "vitest";
import { messagePrintCSS } from "./App";

describe("messagePrintCSS", () => {
  it("uses the configured margin as printable content padding", () => {
    const css = messagePrintCSS(30);

    expect(css).toContain("@page { margin: 0; }");
    expect(css).toContain("body { padding: 30mm; }");
    expect(css).toContain(".print-markdown-content { max-width: none; margin: 0; }");
  });

  it("clamps invalid margins", () => {
    expect(messagePrintCSS(80)).toContain("body { padding: 40mm; }");
    expect(messagePrintCSS(-5)).toContain("body { padding: 0mm; }");
  });
});
