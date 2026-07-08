import { useEffect } from "react";
import { logFrontend } from "./api";
import { errorMessage } from "./appHelpers";

export function useGlobalErrorLogging() {
  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      void logFrontend("error", event.message || "frontend error", {
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: event.error instanceof Error ? event.error.stack : undefined,
      });
    };
    const handleRejection = (event: PromiseRejectionEvent) => {
      void logFrontend("error", "frontend unhandled rejection", {
        reason: errorMessage(event.reason),
      });
    };
    window.addEventListener("error", handleError);
    window.addEventListener("unhandledrejection", handleRejection);
    return () => {
      window.removeEventListener("error", handleError);
      window.removeEventListener("unhandledrejection", handleRejection);
    };
  }, []);
}
