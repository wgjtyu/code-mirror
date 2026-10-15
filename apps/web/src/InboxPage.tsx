import { useEffect, useRef, useState } from "react";
import { StandalonePage } from "./StandalonePage";
import { NavbarInboxContent } from "./NavbarInbox";
import { InboxManualApprovalDialog } from "./InboxInteractionModal";
import { useConsoleContext } from "./ConsoleContext";
import type { InboxInteraction } from "./inboxPresentation";

export function InboxPage() {
  const { inboxProps, refreshPendingPermissions, refreshPendingQuestions, refreshPiApprovals } = useConsoleContext();
  const [openInteraction, setOpenInteraction] = useState<InboxInteraction | null>(null);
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
      <NavbarInboxContent {...inboxProps} onOpenInteraction={setOpenInteraction} />
      <InboxManualApprovalDialog interaction={openInteraction} inboxProps={inboxProps} onClose={() => setOpenInteraction(null)} />
    </StandalonePage>
  );
}
