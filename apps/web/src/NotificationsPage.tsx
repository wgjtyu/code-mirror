import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { NavbarNotificationsContent, type NavbarNotificationsContentProps } from "./NavbarNotifications";
import { useConsoleContext } from "./ConsoleContext";

export function NotificationsPage() {
  const navigate = useNavigate();
  const { notificationProps } = useConsoleContext();

  useEffect(() => {
    notificationProps.onOpen();
  }, []);

  const handleOpenNotification = useCallback<NonNullable<NavbarNotificationsContentProps["onOpenNotification"]>>((item) => {
    notificationProps.onOpenNotification?.(item);
    navigate("/");
  }, [notificationProps, navigate]);

  return (
    <StandalonePage title="Notifications">
      <NavbarNotificationsContent {...notificationProps} showHeader onOpenNotification={handleOpenNotification} />
    </StandalonePage>
  );
}
