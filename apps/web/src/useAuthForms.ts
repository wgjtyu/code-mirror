import { Dispatch, FormEvent, SetStateAction, useEffect, useState } from "react";
import { notifications } from "@mantine/notifications";
import { changePassword, RegistrationSettings, registrationConfig, startRegistration, verifyRegistration } from "./api";
import { BusyAction } from "./appTypes";

export function useAuthForms({
  auth,
  refreshCurrentUser,
  setBusyAction,
  setError,
  signIn,
}: {
  auth: "checking" | "anonymous" | "authenticated";
  refreshCurrentUser: () => Promise<void>;
  setBusyAction: Dispatch<SetStateAction<BusyAction | null>>;
  setError: Dispatch<SetStateAction<string>>;
  signIn: (username: string, password: string) => Promise<void>;
}) {
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [registerStep, setRegisterStep] = useState<"details" | "verify">("details");
  const [registerUsername, setRegisterUsername] = useState("");
  const [registerEmail, setRegisterEmail] = useState("");
  const [registerPassword, setRegisterPassword] = useState("");
  const [registerConfirmPassword, setRegisterConfirmPassword] = useState("");
  const [registerInviteCode, setRegisterInviteCode] = useState("");
  const [registerCode, setRegisterCode] = useState("");
  const [registrationSettings, setRegistrationSettings] = useState<RegistrationSettings>({ enabled: false, requireInvite: false });
  const [turnstileToken, setTurnstileToken] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [changingPassword, setChangingPassword] = useState(false);

  useEffect(() => {
    if (auth !== "anonymous") return;
    let cancelled = false;
    registrationConfig()
      .then((settings) => {
        if (cancelled) return;
        setRegistrationSettings(settings);
        if (!settings.enabled) setAuthMode("login");
      })
      .catch(() => {
        if (!cancelled) {
          setRegistrationSettings((current) => current.enabled ? current : { enabled: false, requireInvite: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [auth]);

  async function submitLogin(event: FormEvent) {
    event.preventDefault();
    setBusyAction("login");
    setError("");
    try {
      await signIn(username, password);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function submitRegisterStart(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!registerUsername.trim()) {
      setError("Username is required.");
      return;
    }
    if (!registerEmail.trim()) {
      setError("Email is required.");
      return;
    }
    if (registerPassword.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (registerPassword !== registerConfirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    if (registrationSettings.requireInvite && !registerInviteCode.trim()) {
      setError("Invite code is required.");
      return;
    }
    if (!turnstileToken) {
      setError("Complete the verification challenge before requesting an email code.");
      return;
    }
    setBusyAction("registerStart");
    try {
      await startRegistration(registerUsername.trim(), registerEmail.trim(), registerPassword, turnstileToken, registerInviteCode.trim() || undefined);
      setRegisterStep("verify");
      setRegisterCode("");
      notifications.show({ title: "Verification email sent", message: "Check your inbox for the Code Mirror verification code.", color: "blue" });
    } catch (err) {
      setError(errorMessage(err));
      setTurnstileToken("");
      window.turnstile?.reset();
    } finally {
      setBusyAction(null);
    }
  }

  async function submitRegisterVerify(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!registerCode.trim()) {
      setError("Verification code is required.");
      return;
    }
    setBusyAction("registerVerify");
    try {
      await verifyRegistration(registerEmail.trim(), registerCode.trim());
      await refreshCurrentUser();
      notifications.show({ title: "Account created", message: "Welcome to Code Mirror.", color: "green" });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  function resetRegisterForm() {
    setRegisterStep("details");
    setRegisterUsername("");
    setRegisterEmail("");
    setRegisterPassword("");
    setRegisterConfirmPassword("");
    setRegisterInviteCode("");
    setRegisterCode("");
    setTurnstileToken("");
    setError("");
    window.turnstile?.reset();
  }

  function resetAuthForms() {
    setAuthMode("login");
    setUsername("");
    setPassword("");
    resetRegisterForm();
  }

  function resetPasswordForm() {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setPasswordError("");
  }

  async function submitPasswordChange(event: FormEvent, onSuccess: () => void) {
    event.preventDefault();
    setPasswordError("");
    if (!currentPassword.trim()) {
      setPasswordError("Current password is required.");
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError("New password must be at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError("New passwords do not match.");
      return;
    }
    setChangingPassword(true);
    try {
      await changePassword(currentPassword, newPassword);
      notifications.show({ title: "Password updated", message: "Your password has been changed.", color: "green" });
      onSuccess();
      resetPasswordForm();
    } catch (err) {
      setPasswordError(errorMessage(err));
    } finally {
      setChangingPassword(false);
    }
  }

  return {
    authMode,
    changingPassword,
    confirmPassword,
    currentPassword,
    newPassword,
    password,
    passwordError,
    registerCode,
    registerConfirmPassword,
    registerEmail,
    registerInviteCode,
    registerPassword,
    registerStep,
    registerUsername,
    registrationSettings,
    resetAuthForms,
    resetPasswordForm,
    resetRegisterForm,
    setAuthMode,
    setConfirmPassword,
    setCurrentPassword,
    setNewPassword,
    setPassword,
    setRegisterCode,
    setRegisterConfirmPassword,
    setRegisterEmail,
    setRegisterInviteCode,
    setRegisterPassword,
    setRegisterUsername,
    setTurnstileToken,
    setUsername,
    submitLogin,
    submitPasswordChange,
    submitRegisterStart,
    submitRegisterVerify,
    username,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
