import { StandalonePage } from "./StandalonePage";
import { NavbarInboxContent } from "./NavbarInbox";
import { useConsoleContext } from "./ConsoleContext";

export function InboxPage() {
  const { inboxProps } = useConsoleContext();
  return (
    <StandalonePage title="Inbox">
      <NavbarInboxContent {...inboxProps} />
    </StandalonePage>
  );
}
