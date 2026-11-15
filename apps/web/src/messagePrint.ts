import { clampPrintMarginMm, type PrintMarginsMm } from "./printSettings";
import { formatLocalDateTime } from "./timeUtils";

export function printDocumentHeaderHTML({ projectName, sessionName, printedAt, endedAt }: { projectName: string; sessionName: string; printedAt: string; endedAt?: string }) {
  const title = [projectName, sessionName].map((value) => value.trim()).filter(Boolean).join(" / ") || "Code Mirror";
  const meta = endedAt ? `Ended ${endedAt} · Printed ${printedAt}` : `Printed ${printedAt}`;
  return `<header class="print-document-header"><div class="print-document-title">${escapeHTML(title)}</div><div class="print-document-meta">${escapeHTML(meta)}</div></header>`;
}

export function formatPrintDateTime(date: Date) {
  return formatLocalDateTime(date, { seconds: true });
}

export function messagePrintCSS({ marginsMm, debugEnabled = false, fontPreset = "system", customFontFamily = "", fontSizePt = 11, layout = "portrait" }: {
  marginsMm: PrintMarginsMm;
  debugEnabled?: boolean;
  fontPreset?: string;
  customFontFamily?: string;
  fontSizePt?: number;
  layout?: "portrait" | "landscape-two-column";
}) {
  // 四条边分别取值，避免打印边距被合并成一个统一值。
  const pageMarginTopMm = clampPrintMarginMm(marginsMm.top);
  const pageMarginRightMm = clampPrintMarginMm(marginsMm.right);
  const pageMarginBottomMm = clampPrintMarginMm(marginsMm.bottom);
  const pageMarginLeftMm = clampPrintMarginMm(marginsMm.left);
  const printFontSizePt = Math.min(18, Math.max(8, Math.round(Number.isFinite(fontSizePt) ? fontSizePt : 11)));
  const printFontFamily = printFontFamilyForPreset(fontPreset, customFontFamily);
  const isLandscape = layout === "landscape-two-column";
  const debugCSS = debugEnabled ? `
      html { background: #ffffff; }
      body {
        outline: 1.5mm solid rgba(220, 38, 38, 0.85);
        outline-offset: -1.5mm;
        background: rgba(59, 130, 246, 0.08) !important;
      }
      .print-markdown-content {
        min-height: 100vh;
        background: rgba(34, 197, 94, 0.08);
      }
    ` : "";
  return `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px;
      color: #0f172a;
      background: #ffffff;
      font-family: ${printFontFamily};
      font-size: ${printFontSizePt}pt;
      line-height: 1.55;
    }
    .print-document-header {
      display: flex;
      justify-content: space-between;
      gap: 24px;
      max-width: 760px;
      margin: 0 auto 22px;
      padding-bottom: 10px;
      border-bottom: 1px solid #dbeafe;
      color: #475569;
      font-size: 0.82em;
    }
    .print-document-title { min-width: 0; overflow-wrap: anywhere; font-weight: 700; color: #0f172a; }
    .print-document-meta { flex: 0 0 auto; text-align: right; white-space: nowrap; }
    .print-markdown-content { max-width: 760px; margin: 0 auto; }
    ${isLandscape ? `.print-markdown-content {
      max-width: none;
      column-count: 2;
      column-gap: 12mm;
      column-rule: 0.25mm solid #dbeafe;
    }
    .print-markdown-content pre, .print-markdown-content table, .print-markdown-content blockquote,
    .print-markdown-content li { break-inside: avoid; }
    .print-markdown-content h1, .print-markdown-content h2, .print-markdown-content h3, .print-markdown-content h4 {
      break-after: avoid-column;
      page-break-after: avoid;
    }
    ` : ""}
    .print-markdown-content > :first-child { margin-top: 0; }
    .print-markdown-content > :last-child { margin-bottom: 0; }
    p, ul, ol, blockquote, pre, table { margin: 0 0 14px; }
    h1, h2, h3, h4 { margin: 22px 0 10px; line-height: 1.2; page-break-after: avoid; }
    h1 { font-size: 1.55rem; }
    h2 { font-size: 1.35rem; }
    h3 { font-size: 1.15rem; }
    h4 { font-size: 1rem; }
    ul, ol { padding-left: 1.35rem; }
    li + li { margin-top: 4px; }
    code { padding: 0.12rem 0.3rem; border-radius: 5px; background: #eff6ff; color: #1d4ed8; font-family: "SFMono-Regular", Consolas, monospace; font-size: 0.92em; }
    pre { overflow: visible; padding: 14px; border: 1px solid #dbeafe; border-radius: 12px; background: #f8fbff; white-space: pre-wrap; page-break-inside: avoid; }
    pre code { padding: 0; background: transparent; color: inherit; }
    blockquote { padding-left: 14px; border-left: 3px solid #93c5fd; color: #475569; }
    table { width: 100%; border-collapse: collapse; page-break-inside: avoid; }
    /* 长 token（如下划线 ID）会把表格撑出页宽，anywhere 允许必要时在词内断行。 */
    th, td { padding: 8px 10px; border: 1px solid #dbeafe; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
    th { background: #eff6ff; }
    a { color: #1d4ed8; text-decoration: underline; }
    @page {
      size: ${isLandscape ? "A4 landscape" : "A4 portrait"};
      /* 边距必须写在 @page 上，body padding 只能作用于文档首尾，中间页会丢上下边距。 */
      margin: ${pageMarginTopMm}mm ${pageMarginRightMm}mm ${pageMarginBottomMm}mm ${pageMarginLeftMm}mm;
      @bottom-right {
        content: "Page " counter(page) " / " counter(pages);
        color: #64748b;
        font-family: ${printFontFamily};
        font-size: 9pt;
      }
    }
    @media print {
      body { padding: 0; }
      .print-document-header { max-width: none; margin: 0 0 18px; }
      .print-markdown-content { max-width: none; margin: 0; }
      ${isLandscape ? ".print-markdown-content { column-count: 2; }" : ".print-markdown-content { column-count: 1; }"}
      ${debugCSS}
    }
  `;
}

function printFontFamilyForPreset(preset: string, customFontFamily: string) {
  if (preset === "serif") return 'Georgia, "Times New Roman", serif';
  if (preset === "mono") return '"SFMono-Regular", Consolas, "Liberation Mono", monospace';
  if (preset === "chinese-sans") return '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  if (preset === "chinese-serif") return '"Songti SC", SimSun, "Noto Serif CJK SC", serif';
  if (preset === "custom") return sanitizePrintFontFamily(customFontFamily) || '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  return '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
}

function sanitizePrintFontFamily(value: string) {
  return value.replace(/[;\n\r{}<>]/g, "").trim().slice(0, 160);
}

function escapeHTML(value: string) {
  return value.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[char] || char));
}
