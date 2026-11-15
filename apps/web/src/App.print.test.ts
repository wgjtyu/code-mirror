import { describe, expect, it } from "vitest";
import { messagePrintCSS, printDocumentHeaderHTML } from "./App";
import type { PrintMarginsMm } from "./printSettings";

function margins(top: number, right = top, bottom = top, left = top): PrintMarginsMm {
  return { top, right, bottom, left };
}

describe("messagePrintCSS", () => {
  it("applies the configured margins to every printed page through @page", () => {
    const css = messagePrintCSS({ marginsMm: margins(30) });

    expect(css).toContain("@page {");
    expect(css).toContain("size: A4 portrait;");
    expect(css).toContain("margin: 30mm 30mm 30mm 30mm;");
    expect(css).toContain('content: "Page " counter(page) " / " counter(pages);');
    expect(css).toContain("body { padding: 0; }");
    expect(css).toContain(".print-document-header { max-width: none; margin: 0 0 18px; }");
    expect(css).toContain('font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;');
    expect(css).toContain("font-size: 11pt;");
    expect(css).toContain(".print-markdown-content { max-width: none; margin: 0; }");
    expect(css).not.toContain("outline: 1.5mm solid");
  });

  it("applies each page margin side independently", () => {
    const css = messagePrintCSS({ marginsMm: { top: 10, right: 20, bottom: 30, left: 40 } });

    expect(css).toContain("margin: 10mm 20mm 30mm 40mm;");
  });

  it("wraps long table cell tokens to keep tables inside the printable area", () => {
    const css = messagePrintCSS({ marginsMm: margins(18) });

    expect(css).toContain("th, td { padding: 8px 10px; border: 1px solid #dbeafe; text-align: left; vertical-align: top; overflow-wrap: anywhere; }");
  });

  it("uses A4 landscape double-column layout when selected", () => {
    const css = messagePrintCSS({ marginsMm: margins(18), layout: "landscape-two-column" });

    expect(css).toContain("size: A4 landscape;");
    expect(css).toContain("column-count: 2;");
    expect(css).toContain("column-gap: 12mm;");
    expect(css).toContain(".print-markdown-content pre, .print-markdown-content table");
    expect(css).toContain(".print-markdown-content li { break-inside: avoid; }");
    expect(css).not.toContain(".print-markdown-content ul, .print-markdown-content ol { break-inside: avoid; }");
    expect(css).not.toContain(".print-markdown-content > * { break-inside: avoid; }");
  });

  it("clamps invalid margins per side", () => {
    const css = messagePrintCSS({ marginsMm: { top: 80, right: -5, bottom: 40, left: 12.6 } });

    expect(css).toContain("margin: 40mm 0mm 40mm 13mm;");
  });

  it("adds printable area debug styles when enabled", () => {
    const css = messagePrintCSS({ marginsMm: { top: 12, right: 4, bottom: 8, left: 6 }, debugEnabled: true });

    expect(css).toContain("outline: 1.5mm solid rgba(220, 38, 38, 0.85);");
    expect(css).toContain("background: rgba(59, 130, 246, 0.08) !important;");
    expect(css).toContain("min-height: 100vh;");
    expect(css).toContain("background: rgba(34, 197, 94, 0.08);");
  });

  it("uses configured print font settings", () => {
    const css = messagePrintCSS({
      marginsMm: margins(18),
      fontPreset: "custom",
      customFontFamily: 'Inter; body{} <script>, "PingFang SC"',
      fontSizePt: 16,
    });

    expect(css).toContain('font-family: Inter body script, "PingFang SC";');
    expect(css).toContain("font-size: 16pt;");
  });

  it("clamps print font size", () => {
    expect(messagePrintCSS({ marginsMm: margins(18), fontSizePt: 40 })).toContain("font-size: 18pt;");
    expect(messagePrintCSS({ marginsMm: margins(18), fontSizePt: 4 })).toContain("font-size: 8pt;");
  });

  it("renders an escaped print document header with the session end time", () => {
    const html = printDocumentHeaderHTML({
      projectName: "code <mirror>",
      sessionName: "Fix & test \"print\"",
      printedAt: "2026-07-01 11:32:10",
      endedAt: "2026-07-01 11:30:05",
    });

    expect(html).toContain("code &lt;mirror&gt; / Fix &amp; test &quot;print&quot;");
    expect(html).toContain("Ended 2026-07-01 11:30:05 · Printed 2026-07-01 11:32:10");
    expect(html).toContain('class="print-document-header"');
  });

  it("omits the session end time when it is unavailable", () => {
    const html = printDocumentHeaderHTML({
      projectName: "Code Mirror",
      sessionName: "Session",
      printedAt: "2026-07-01 11:32:10",
    });

    expect(html).toContain(">Printed 2026-07-01 11:32:10<");
    expect(html).not.toContain("Ended");
  });
});
