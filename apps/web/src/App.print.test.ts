import { describe, expect, it } from "vitest";
import { messagePrintCSS } from "./App";

describe("messagePrintCSS", () => {
  it("uses the configured margin as printable content padding", () => {
    const css = messagePrintCSS(30);

    expect(css).toContain("@page { margin: 0; }");
    expect(css).toContain("body { padding: 30mm; }");
    expect(css).toContain(".print-markdown-content { max-width: none; margin: 0; }");
    expect(css).not.toContain("outline: 1.5mm solid");
  });

  it("clamps invalid margins", () => {
    expect(messagePrintCSS(80)).toContain("body { padding: 40mm; }");
    expect(messagePrintCSS(-5)).toContain("body { padding: 0mm; }");
  });

  it("adds printable area debug styles when enabled", () => {
    const css = messagePrintCSS(12, true);

    expect(css).toContain("outline: 1.5mm solid rgba(220, 38, 38, 0.85);");
    expect(css).toContain("background: rgba(59, 130, 246, 0.08) !important;");
    expect(css).toContain("min-height: calc(100vh - (12mm * 2));");
    expect(css).toContain("background: rgba(34, 197, 94, 0.08);");
  });
});
