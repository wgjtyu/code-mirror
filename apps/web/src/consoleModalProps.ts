import { ComponentProps } from "react";
import { ChangePasswordModal } from "./ChangePasswordModal";
import { DeviceRegisterModal } from "./DeviceRegisterModal";
import { ResourceShareModal } from "./ResourceShareModal";
import { SettingsModal } from "./SettingsModal";

export type ConsoleModalProps = {
  changePasswordModalProps: ComponentProps<typeof ChangePasswordModal>;
  deviceRegisterModalProps: ComponentProps<typeof DeviceRegisterModal>;
  resourceShareModalProps: ComponentProps<typeof ResourceShareModal>;
  settingsModalProps: ComponentProps<typeof SettingsModal>;
};

export function buildConsoleModalProps(props: ConsoleModalProps): ConsoleModalProps {
  return props;
}
