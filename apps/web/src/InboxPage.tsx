import { useEffect, useRef } from "react";
import { StandalonePage } from "./StandalonePage";
import { NavbarInboxContent } from "./NavbarInbox";
import { useConsoleContext } from "./ConsoleContext";

export function InboxPage() {
  const { inboxProps, refreshPendingPermissions, refreshPendingQuestions, refreshPiApprovals } = useConsoleContext();
  const refreshPendingPermissionsRef = useRef(refreshPendingPermissions);
  const refreshPendingQuestionsRef = useRef(refreshPendingQuestions);
  refreshPendingPermissionsRef.current = refreshPendingPermissions;
  refreshPendingQuestionsRef.current = refreshPendingQuestions;
  useEffect(() => {
    void refreshPendingQuestionsRef.current("inbox-mount");
    void refreshPendingPermissionsRef.current();
    void refreshPiApprovals();
  }, []);
  return (
    <StandalonePage title="Inbox">
      <NavbarInboxContent {...inboxProps} />
    </StandalonePage>
  );
}
