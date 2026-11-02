import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { NavbarInboxContent } from "./NavbarInbox";
import { InboxHistoryApprovalDialog, InboxManualApprovalDialog } from "./InboxInteractionModal";
import { useConsoleContext } from "./ConsoleContext";
import { inboxInteractionPath } from "./routes";
import { interactionSessionId, type InboxInteraction } from "./inboxPresentation";
import type { InboxHistoryItem } from "./store";

export function InboxPage() {
  const { inboxProps, refreshPiApprovals, isMobileConsole } = useConsoleContext();
  const navigate = useNavigate();
  const location = useLocation();
  const [openInteraction, setOpenInteraction] = useState<InboxInteraction | null>(null);
  const [openHistory, setOpenHistory] = useState<InboxHistoryItem | null>(null);
  useEffect(() => {
    void refreshPiApprovals();
  }, [refreshPiApprovals]);
  useEffect(() => {
    if (!isMobileConsole) return;
    setOpenInteraction(null);
  }, [isMobileConsole]);
  // 移动端从 Inbox 打开审批时沿用自动展示的独立页面，桌面端保留弹窗。
  function handleOpenInteraction(interaction: InboxInteraction) {
    if (!isMobileConsole) {
      setOpenInteraction(interaction);
      return;
    }
    navigate(
      inboxInteractionPath(
        interaction.item.deviceId,
        interaction.kind,
        interaction.item.id,
        interaction.item.projectPath,
        interactionSessionId(interaction),
      ),
      { state: { returnTo: location.pathname + location.search } },
    );
  }
  return (
    <StandalonePage title="Inbox">
      <NavbarInboxContent {...inboxProps} onOpenInteraction={handleOpenInteraction} onOpenHistory={setOpenHistory} />
      {!isMobileConsole && (
        <InboxManualApprovalDialog interaction={openInteraction} inboxProps={inboxProps} onClose={() => setOpenInteraction(null)} />
      )}
      <InboxHistoryApprovalDialog entry={openHistory} inboxProps={inboxProps} onClose={() => setOpenHistory(null)} />
    </StandalonePage>
  );
}
