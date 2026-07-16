import { useCallback } from "react";
import { useNavigate } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { NavbarSharedContent, type NavbarSharedContentProps } from "./NavbarShared";
import { useConsoleContext } from "./ConsoleContext";

export function SharesPage() {
  const navigate = useNavigate();
  const { sharedProps } = useConsoleContext();

  const handleOpenProject = useCallback<NavbarSharedContentProps["onOpenProject"]>((project) => {
    sharedProps.onOpenProject(project);
    navigate("/");
  }, [sharedProps, navigate]);

  const handleOpenSession = useCallback<NavbarSharedContentProps["onOpenSession"]>((session) => {
    sharedProps.onOpenSession(session);
    navigate("/");
  }, [sharedProps, navigate]);

  return (
    <StandalonePage title="Shares">
      <NavbarSharedContent {...sharedProps} onOpenProject={handleOpenProject} onOpenSession={handleOpenSession} />
    </StandalonePage>
  );
}
