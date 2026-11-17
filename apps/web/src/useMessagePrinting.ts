import { useCallback, useRef } from "react";
import { isPiProjectWorkspaceKey, MessageBundle, ProjectResource, Session } from "./api";
import { projectName } from "./appHelpers";
import { formatPrintDateTime, messagePrintCSS, printDocumentHeaderHTML } from "./messagePrint";
import { printableMessageMarkdown } from "./messageUtils";
import { sessionPiEndedAt } from "./piEvent";
import type { PrintMarginsMm } from "./printSettings";
import { useWebStore } from "./store";

type UseMessagePrintingOptions = {
  activeDirectory: string;
  printCustomFontFamily: string;
  printDebugEnabled: boolean;
  printFontPreset: string;
  printFontSizePt: number;
  printMarginsMm: PrintMarginsMm;
  printLayout: "portrait" | "landscape-two-column";
  projectPathInput: string;
  projectResourcesByDirectory: Record<string, ProjectResource>;
  resolveSessionTitle: (sessionID: string) => string;
  selectedSession?: Session;
  selectedSessionId: string;
  sessionStatus: string;
  setError: (error: string) => void;
};

export function useMessagePrinting({
  activeDirectory,
  printCustomFontFamily,
  printDebugEnabled,
  printFontPreset,
  printFontSizePt,
  printMarginsMm,
  printLayout,
  projectPathInput,
  projectResourcesByDirectory,
  resolveSessionTitle,
  selectedSession,
  selectedSessionId,
  sessionStatus,
  setError,
}: UseMessagePrintingOptions) {
  // Both callbacks keep a stable identity so the message list can memoize
  // cards by message identity. `printMessage` only runs from a click handler,
  // so it reads the newest closure through a ref.
  const canPrintMessage = useCallback(
    (message: MessageBundle) => Boolean(printableMessageMarkdown(message)),
    [],
  );

  const latestPrintMessageRef = useRef<(message: MessageBundle, contentHTML: string) => void>(() => undefined);
  latestPrintMessageRef.current = printMessageWithCurrentSettings;
  const printMessage = useCallback((message: MessageBundle, contentHTML: string) => {
    latestPrintMessageRef.current(message, contentHTML);
  }, []);

  function printMessageWithCurrentSettings(message: MessageBundle, contentHTML: string) {
    if (!printableMessageMarkdown(message) || !contentHTML.trim()) {
      setError("No markdown text found in this message.");
      return;
    }

    const printWindow = window.open("", "_blank", "width=900,height=720");
    if (!printWindow) {
      setError("Unable to open print window. Check popup blocking settings.");
      return;
    }

    const printProjectPath = selectedSession?.directory || activeDirectory || projectPathInput.trim();
    const printProjectName = (printProjectPath && projectResourcesByDirectory[printProjectPath]?.title?.trim()) || (printProjectPath ? projectName(printProjectPath) : "Project");
    const printSessionName = selectedSession?.title?.trim() || resolveSessionTitle(selectedSessionId);
    // 只有 Pi 消息带逐轮速度；会话仍在生成时没有结束时刻。
    // 旧 Pi 会话缺少速度指标时，退回目录里的最后活动时间。
    const isPiSession = isPiProjectWorkspaceKey(selectedSession?.directory || activeDirectory);
    const printEndedAt = isPiSession && sessionStatus !== "busy" && sessionStatus !== "retry"
      ? sessionPiEndedAt(useWebStore.getState().messages) ?? selectedSession?.lastActivityTime
      : undefined;
    const printEndedAtText = typeof printEndedAt === "number" && Number.isFinite(printEndedAt) && printEndedAt > 0
      ? formatPrintDateTime(new Date(printEndedAt))
      : "";
    const printHeaderHTML = printDocumentHeaderHTML({
      endedAt: printEndedAtText,
      printedAt: formatPrintDateTime(new Date()),
      projectName: printProjectName,
      sessionName: printSessionName,
    });

    printWindow.document.write(`<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Print message</title>
  <style>${messagePrintCSS({
    marginsMm: printMarginsMm,
    layout: printLayout,
    debugEnabled: printDebugEnabled,
    fontPreset: printFontPreset,
    customFontFamily: printCustomFontFamily,
    fontSizePt: printFontSizePt,
  })}</style>
</head>
<body>${printHeaderHTML}<main class="markdown-content print-markdown-content">${contentHTML}</main></body>
</html>`);
    printWindow.document.close();
    printWindow.focus();
    const closePrintWindow = () => {
      if (!printWindow.closed) printWindow.close();
    };
    printWindow.onafterprint = closePrintWindow;
    window.setTimeout(() => {
      printWindow.print();
      window.setTimeout(closePrintWindow, 500);
    }, 100);
  }

  return { canPrintMessage, printMessage };
}
