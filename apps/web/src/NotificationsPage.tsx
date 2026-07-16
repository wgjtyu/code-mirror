import { StandalonePage } from "./StandalonePage";
import { NavbarNotificationsContent } from "./NavbarNotifications";
import { useConsoleContext } from "./ConsoleContext";

export function NotificationsPage() {
  const { notificationProps } = useConsoleContext();
  return (
    <StandalonePage title="Notifications">
      <NavbarNotificationsContent {...notificationProps} showHeader />
    </StandalonePage>
  );
}
