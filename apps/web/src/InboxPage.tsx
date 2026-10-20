import { useEffect, useState } from "react";
import { StandalonePage } from "./StandalonePage";
import { NavbarInboxContent } from "./NavbarInbox";
import { InboxHistoryApprovalDialog, InboxManualApprovalDialog } from "./InboxInteractionModal";
import { useConsoleContext } from "./ConsoleContext";
import type { InboxInteraction } from "./inboxPresentation";
import type { InboxHistoryItem } from "./store";

export function InboxPage() {
  const { inboxProps, refreshPiApprovals } = useConsoleContext();
  const [openInteraction, setOpenInteraction] = useState<InboxInteraction | null>(null);
  const [openHistory, setOpenHistory] = useState<InboxHistoryItem | null>(null);
  useEffect(() => {
    void refreshPiApprovals();
  }, [refreshPiApprovals]);
  return (
    <StandalonePage title="Inbox">
      <NavbarInboxContent {...inboxProps} onOpenInteraction={setOpenInteraction} onOpenHistory={setOpenHistory} />
      <InboxManualApprovalDialog interaction={openInteraction} inboxProps={inboxProps} onClose={() => setOpenInteraction(null)} />
      <InboxHistoryApprovalDialog entry={openHistory} inboxProps={inboxProps} onClose={() => setOpenHistory(null)} />
    </StandalonePage>
  );
}
