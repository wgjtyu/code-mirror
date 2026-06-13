import { FormEvent, useEffect, useRef } from "react";
import { Alert, Box, Button, Card, PasswordInput, SegmentedControl, Stack, Text, TextInput, Title } from "@mantine/core";
import { RegistrationSettings } from "./api";

const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY || "";

export function AuthPage({
  authMode,
  busyAction,
  error,
  password,
  registerCode,
  registerConfirmPassword,
  registerEmail,
  registerInviteCode,
  registerPassword,
  registerStep,
  registerUsername,
  registrationSettings,
  resetRegisterForm,
  setAuthMode,
  setError,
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
  submitRegisterStart,
  submitRegisterVerify,
  username,
}: {
  authMode: "login" | "register";
  busyAction: string | null;
  error: string;
  password: string;
  registerCode: string;
  registerConfirmPassword: string;
  registerEmail: string;
  registerInviteCode: string;
  registerPassword: string;
  registerStep: "details" | "verify";
  registerUsername: string;
  registrationSettings: RegistrationSettings;
  resetRegisterForm: () => void;
  setAuthMode: (mode: "login" | "register") => void;
  setError: (error: string) => void;
  setPassword: (value: string) => void;
  setRegisterCode: (value: string) => void;
  setRegisterConfirmPassword: (value: string) => void;
  setRegisterEmail: (value: string) => void;
  setRegisterInviteCode: (value: string) => void;
  setRegisterPassword: (value: string) => void;
  setRegisterUsername: (value: string) => void;
  setTurnstileToken: (token: string) => void;
  setUsername: (value: string) => void;
  submitLogin: (event: FormEvent) => void;
  submitRegisterStart: (event: FormEvent) => void;
  submitRegisterVerify: (event: FormEvent) => void;
  username: string;
}) {
  return (
    <Box className="page-shell login-shell">
      <Card className="login-card" shadow="xl" padding="xl" radius="xl" withBorder>
        <Stack gap="lg">
          <Box>
            <Text className="eyebrow">Code Mirror</Text>
            <Title order={1} className="hero-title">Remote opencode control plane</Title>
            <Text c="dimmed" mt="md">Sign in to reach your private Agent tunnel. Raw opencode ports stay local.</Text>
          </Box>
          {registrationSettings.enabled && (
            <SegmentedControl
              value={authMode}
              onChange={(value) => { setAuthMode(value as "login" | "register"); setError(""); }}
              data={[{ value: "login", label: "Sign in" }, { value: "register", label: "Create account" }]}
              fullWidth
            />
          )}
          {authMode === "login" ? (
            <form onSubmit={submitLogin}>
              <Stack gap="md">
                <TextInput label="Username or email" value={username} onChange={(event) => setUsername(event.currentTarget.value)} />
                <PasswordInput label="Password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} placeholder="Password" />
                <Button type="submit" loading={busyAction === "login"} size="md">Enter console</Button>
              </Stack>
            </form>
          ) : registerStep === "details" ? (
            <form onSubmit={submitRegisterStart}>
              <Stack gap="md">
                <TextInput label="Username" value={registerUsername} onChange={(event) => setRegisterUsername(event.currentTarget.value)} />
                <TextInput label="Email" type="email" value={registerEmail} onChange={(event) => setRegisterEmail(event.currentTarget.value)} />
                <PasswordInput label="Password" value={registerPassword} onChange={(event) => setRegisterPassword(event.currentTarget.value)} autoComplete="new-password" />
                <PasswordInput label="Confirm password" value={registerConfirmPassword} onChange={(event) => setRegisterConfirmPassword(event.currentTarget.value)} autoComplete="new-password" />
                {registrationSettings.requireInvite && (
                  <TextInput label="Invite code" value={registerInviteCode} onChange={(event) => setRegisterInviteCode(event.currentTarget.value)} />
                )}
                <TurnstileWidget siteKey={TURNSTILE_SITE_KEY} onToken={setTurnstileToken} />
                <Button type="submit" loading={busyAction === "registerStart"} size="md">Send verification code</Button>
              </Stack>
            </form>
          ) : (
            <form onSubmit={submitRegisterVerify}>
              <Stack gap="md">
                <Alert color="blue" title="Check your email">We sent a verification code to {registerEmail.trim()}.</Alert>
                <TextInput label="Verification code" value={registerCode} onChange={(event) => setRegisterCode(event.currentTarget.value)} />
                <Button type="submit" loading={busyAction === "registerVerify"} size="md">Verify and create account</Button>
                <Button type="button" variant="subtle" onClick={resetRegisterForm}>Use a different email</Button>
              </Stack>
            </form>
          )}
          {error && <Alert color="red" title={authMode === "login" ? "Sign in failed" : "Registration failed"}>{error}</Alert>}
        </Stack>
      </Card>
    </Box>
  );
}

function TurnstileWidget({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIDRef = useRef("");

  useEffect(() => {
    if (!siteKey || !containerRef.current) return;
    let cancelled = false;
    const renderWidget = () => {
      if (cancelled || !containerRef.current || !window.turnstile || widgetIDRef.current) return;
      widgetIDRef.current = window.turnstile.render(containerRef.current, {
        sitekey: siteKey,
        callback: (token: string) => onToken(token),
        "expired-callback": () => onToken(""),
        "error-callback": () => onToken(""),
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
      script.onload = renderWidget;
      document.head.append(script);
    }

    return () => {
      cancelled = true;
      if (widgetIDRef.current) {
        window.turnstile?.remove(widgetIDRef.current);
        widgetIDRef.current = "";
      }
    };
  }, [onToken, siteKey]);

  if (!siteKey) {
    return <Alert color="orange" title="Registration unavailable">Turnstile site key is not configured.</Alert>;
  }
  return <div ref={containerRef} />;
}
