import { FormEvent } from "react";
import { Alert, Button, Group, Modal, PasswordInput, Stack } from "@mantine/core";
import { useMobileOverlay } from "./useMobileOverlayHistory";

type ChangePasswordModalProps = {
  changingPassword: boolean;
  confirmPassword: string;
  currentPassword: string;
  newPassword: string;
  onClose: () => void;
  opened: boolean;
  passwordError: string;
  resetPasswordForm: () => void;
  setConfirmPassword: (value: string) => void;
  setCurrentPassword: (value: string) => void;
  setNewPassword: (value: string) => void;
  submitPasswordChange: (event: FormEvent, onSuccess: () => void) => void;
};

export function ChangePasswordModal({
  changingPassword,
  confirmPassword,
  currentPassword,
  newPassword,
  onClose,
  opened,
  passwordError,
  resetPasswordForm,
  setConfirmPassword,
  setCurrentPassword,
  setNewPassword,
  submitPasswordChange,
}: ChangePasswordModalProps) {
  const { handleClose } = useMobileOverlay("change-password", opened, onClose);
  const close = () => {
    handleClose();
    resetPasswordForm();
  };

  return (
    <Modal opened={opened} onClose={close} title="Change password" centered closeButtonProps={{ "aria-label": "Close change password dialog" }}>
      <form onSubmit={(event) => submitPasswordChange(event, close)}>
        <Stack gap="md">
          <PasswordInput label="Current password" value={currentPassword} onChange={(event) => setCurrentPassword(event.currentTarget.value)} autoComplete="current-password" />
          <PasswordInput label="New password" value={newPassword} onChange={(event) => setNewPassword(event.currentTarget.value)} autoComplete="new-password" />
          <PasswordInput label="Confirm new password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.currentTarget.value)} autoComplete="new-password" />
          {passwordError && <Alert color="red" title="Password update failed">{passwordError}</Alert>}
          <Group justify="flex-end" gap="xs">
            <Button variant="light" onClick={close}>Cancel</Button>
            <Button type="submit" loading={changingPassword}>Update password</Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
