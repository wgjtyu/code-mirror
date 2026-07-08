import { useState } from "react";
import { SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";

export function useSessionStatusState() {
  const [sessionStatus, setSessionStatusValue] = useState<SessionStatusType>("unknown");
  const [sessionStatusDetail, setSessionStatusDetailValue] = useState<SessionStatusDetail>({ type: "unknown" });

  function setSessionStatus(status: SessionStatusType) {
    setSessionStatusValue(status);
    setSessionStatusDetailValue((current) => current.type === status ? current : { type: status });
  }

  function setSessionStatusDetail(status: SessionStatusDetail) {
    setSessionStatusValue(status.type);
    setSessionStatusDetailValue(status);
  }

  return { sessionStatus, sessionStatusDetail, setSessionStatus, setSessionStatusDetail, setSessionStatusDetailValue, setSessionStatusValue };
}
