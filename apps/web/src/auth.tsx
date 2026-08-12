import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Box, Button, Card, Loader, Stack, Text, Title } from "@mantine/core";
import { CurrentUser, login as apiLogin, logout as apiLogout, logFrontend, me, RequestError, unauthorizedEventName } from "./api";
import { errorMessage } from "./appHelpers";
import { closeAllDirectTransports } from "./directTransport";
import { clearAllPromptAttachmentDrafts } from "./promptAttachmentDraftDb";

export type AuthState = "checking" | "anonymous" | "authenticated";

type AuthContextValue = {
  auth: AuthState;
  currentUser: CurrentUser | null;
  signIn: (username: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  clearLocalAuth: () => void;
  refreshCurrentUser: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>("checking");
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);

  const clearLocalAuth = useCallback(() => {
    closeAllDirectTransports();
    setCurrentUser(null);
    setAuth("anonymous");
  }, []);

  const handleUnauthorized = useCallback(() => {
    clearAllPromptAttachmentDrafts().catch((err) => {
      void logFrontend("error", "unauthorized attachment draft clear failed", {
        message: errorMessage(err),
      });
    });
    clearLocalAuth();
  }, [clearLocalAuth]);

  const dispatchUnauthorized = useCallback(() => {
    window.dispatchEvent(new CustomEvent(unauthorizedEventName));
  }, []);

  useEffect(() => {
    me({ suppressUnauthorizedEvent: true })
      .then((user) => {
        setCurrentUser(user);
        setAuth("authenticated");
      })
      .catch((err) => {
        if (err instanceof RequestError && err.status === 401) {
          dispatchUnauthorized();
        } else {
          clearLocalAuth();
        }
      });
  }, [clearLocalAuth, dispatchUnauthorized]);

  useEffect(() => {
    window.addEventListener(unauthorizedEventName, handleUnauthorized);
    return () => window.removeEventListener(unauthorizedEventName, handleUnauthorized);
  }, [handleUnauthorized]);

  const value = useMemo<AuthContextValue>(() => ({
    auth,
    currentUser,
    signIn: async (username, password) => {
      await apiLogin(username, password);
      const user = await me();
      setCurrentUser(user);
      setAuth("authenticated");
    },
    signOut: async () => {
      try {
        await apiLogout();
      } finally {
        clearLocalAuth();
      }
    },
    clearLocalAuth,
    refreshCurrentUser: async () => {
      const user = await me();
      setCurrentUser(user);
      setAuth("authenticated");
    },
  }), [auth, clearLocalAuth, currentUser]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}

export function RequireAdmin({ children }: { children: ReactNode }) {
  const { auth, currentUser } = useAuth();

  if (auth === "checking") {
    return (
      <Box className="boot-screen">
        <Loader />
        <Text c="dimmed">Checking admin access...</Text>
      </Box>
    );
  }

  if (auth !== "authenticated" || currentUser?.role !== "admin") {
    const anonymous = auth !== "authenticated";
    return (
      <Box className="page-shell admin-denied-shell">
        <Card className="login-card" shadow="xl" padding="xl" radius="xl" withBorder>
          <Stack gap="md">
            <Text className="eyebrow">Code Mirror Admin</Text>
            <Title order={1} className="hero-title">{anonymous ? "Sign in required" : "Admin access required"}</Title>
            <Text c="dimmed">{anonymous ? "Return to the console and sign in before opening the admin area." : "Your current account cannot manage Code Mirror users."}</Text>
            <Button component={Link} to="/">Return to console</Button>
          </Stack>
        </Card>
      </Box>
    );
  }

  return <>{children}</>;
}
