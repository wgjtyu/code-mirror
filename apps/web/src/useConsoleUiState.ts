import { useState } from "react";
import { MobilePane } from "./MobileDeviceList";

export function useConsoleUiState() {
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [deviceModalOpen, setDeviceModalOpen] = useState(false);
  const [mobilePane, setMobilePane] = useState<MobilePane>("devices");
  const [error, setError] = useState("");
  const [messagesLoading, setMessagesLoading] = useState(false);

  return {
    deviceModalOpen,
    error,
    messagesLoading,
    mobilePane,
    passwordModalOpen,
    settingsModalOpen,
    setDeviceModalOpen,
    setError,
    setMessagesLoading,
    setMobilePane,
    setPasswordModalOpen,
    setSettingsModalOpen,
  };
}
