import { sessionHasTerminalError } from "./messageUtils";
import { useWebStore } from "./store";
import { useMessageDiagnostics } from "./useMessageDiagnostics";

type MessageDiagnosticsReporterProps = Omit<
  Parameters<typeof useMessageDiagnostics>[0],
  "messages" | "selectedSessionTerminalError" | "sessionStatus"
> & { sessionStatus: string };

/**
 * 诊断追踪器订阅消息列表并渲染空内容。把订阅隔离在独立组件里，流式更新只会
 * 重渲染这个空组件，不会带动 App 与整棵控制台树。
 */
export function MessageDiagnosticsReporter({
  sessionStatus,
  ...options
}: MessageDiagnosticsReporterProps) {
  const messages = useWebStore((state) => state.messages);
  const terminalError = useWebStore((state) => sessionHasTerminalError(state.messages));
  useMessageDiagnostics({
    ...options,
    messages,
    selectedSessionTerminalError:
      terminalError && sessionStatus !== "busy" && sessionStatus !== "retry",
    sessionStatus,
  });
  return null;
}
