import { StandalonePage } from "./StandalonePage";
import { NavbarSharedContent } from "./NavbarShared";
import { useConsoleContext } from "./ConsoleContext";

export function SharesPage() {
  const { sharedProps } = useConsoleContext();
  return (
    <StandalonePage title="Shares">
      <NavbarSharedContent {...sharedProps} />
    </StandalonePage>
  );
}
