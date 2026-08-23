import { describe, expect, it } from "vitest";
import { messagePrintCSS, printDocumentHeaderHTML } from "./App";

describe("messagePrintCSS", () => {
  it("uses the configured margin as printable content padding", () => {
    const css = messagePrintCSS({ marginMm: 30 });

    expect(css).toContain("@page {");
    expect(css).toContain("size: A4 portrait;");
    expect(css).toContain("margin: 0;");
    expect(css).toContain('content: "Page " counter(page) " / " counter(pages);');
    expect(css).toContain("body { padding: 30mm; }");
    expect(css).toContain(".print-document-header { max-width: none; margin: 0 0 18px; }");
    expect(css).toContain('font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;');
    expect(css).toContain("font-size: 11pt;");
    expect(css).toContain(".print-markdown-content { max-width: none; margin: 0; }");
    expect(css).not.toContain("outline: 1.5mm solid");
  });

  it("uses A4 landscape double-column layout when selected", () => {
    const css = messagePrintCSS({ marginMm: 18, layout: "landscape-two-column" });

    expect(css).toContain("size: A4 landscape;");
    expect(css).toContain("column-count: 2;");
    expect(css).toContain("column-gap: 12mm;");
    expect(css).toContain(".print-markdown-content pre, .print-markdown-content table");
    expect(css).toContain(".print-markdown-content li { break-inside: avoid; }");
    expect(css).not.toContain(".print-markdown-content ul, .print-markdown-content ol { break-inside: avoid; }");
    expect(css).not.toContain(".print-markdown-content > * { break-inside: avoid; }");
  });

  it("clamps invalid margins", () => {
    expect(messagePrintCSS({ marginMm: 80 })).toContain("body { padding: 40mm; }");
    expect(messagePrintCSS({ marginMm: -5 })).toContain("body { padding: 0mm; }");
  });

  it("adds printable area debug styles when enabled", () => {
    const css = messagePrintCSS({ marginMm: 12, debugEnabled: true });

    expect(css).toContain("outline: 1.5mm solid rgba(220, 38, 38, 0.85);");
    expect(css).toContain("background: rgba(59, 130, 246, 0.08) !important;");
    expect(css).toContain("min-height: calc(100vh - (12mm * 2));");
    expect(css).toContain("background: rgba(34, 197, 94, 0.08);");
  });

  it("uses configured print font settings", () => {
    const css = messagePrintCSS({
      marginMm: 18,
      fontPreset: "custom",
      customFontFamily: 'Inter; body{} <script>, "PingFang SC"',
      fontSizePt: 16,
    });

    expect(css).toContain('font-family: Inter body script, "PingFang SC";');
    expect(css).toContain("font-size: 16pt;");
  });

  it("clamps print font size", () => {
    expect(messagePrintCSS({ marginMm: 18, fontSizePt: 40 })).toContain("font-size: 18pt;");
    expect(messagePrintCSS({ marginMm: 18, fontSizePt: 4 })).toContain("font-size: 8pt;");
  });

  it("renders an escaped print document header", () => {
    const html = printDocumentHeaderHTML({
      projectName: "code <mirror>",
      sessionName: "Fix & test \"print\"",
      printedAt: "2026-07-01 11:32:10",
    });

    expect(html).toContain("code &lt;mirror&gt; / Fix &amp; test &quot;print&quot;");
    expect(html).toContain("Printed 2026-07-01 11:32:10");
    expect(html).toContain('class="print-document-header"');
  });
});
