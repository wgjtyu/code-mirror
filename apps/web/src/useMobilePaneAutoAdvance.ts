import { useEffect } from "react";
import { MobilePane } from "./MobileDeviceList";

type UseMobilePaneAutoAdvanceOptions = {
  deviceCount: number;
  isMobileConsole: boolean;
  selectedDeviceId: string;
  setMobilePane: (updater: (current: MobilePane) => MobilePane) => void;
};

export function useMobilePaneAutoAdvance({ deviceCount, isMobileConsole, selectedDeviceId, setMobilePane }: UseMobilePaneAutoAdvanceOptions) {
  useEffect(() => {
    if (!isMobileConsole) return;
    setMobilePane((current) => {
      if (current === "devices" && deviceCount === 1) return "projects";
      if (current !== "devices" && deviceCount !== 1 && !selectedDeviceId) return "devices";
      return current;
    });
  }, [deviceCount, isMobileConsole, selectedDeviceId, setMobilePane]);
}
