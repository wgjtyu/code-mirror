import { Component, ErrorInfo, lazy, ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useNavigate, useParams } from "react-router";
import { Box, Button, Loader, Text } from "@mantine/core";
import { logFrontend, resolveSession } from "./api";
import { AuthProvider, RequireAdmin } from "./auth";
import { App } from "./App";
import { canonicalPathFromLegacySession, parseLegacySessionSuffix } from "./routes";

const AdminPage = lazy(() => import("./AdminPage").then((module) => ({ default: module.AdminPage })));
const IndexPage = lazy(() => import("./IndexPage").then((module) => ({ default: module.IndexPage })));
const InboxPage = lazy(() => import("./InboxPage").then((module) => ({ default: module.InboxPage })));
const InboxInteractionPage = lazy(() => import("./InboxInteractionPage").then((module) => ({ default: module.InboxInteractionPage })));
const SharesPage = lazy(() => import("./SharesPage").then((module) => ({ default: module.SharesPage })));
const NotificationsPage = lazy(() => import("./NotificationsPage").then((module) => ({ default: module.NotificationsPage })));
const SessionTodosPage = lazy(() => import("./SessionTodosPage").then((module) => ({ default: module.SessionTodosPage })));
const ToolDetailPage = lazy(() => import("./ToolDetailPage").then((module) => ({ default: module.ToolDetailPage })));
const SubAgentPage = lazy(() => import("./SubAgentPage").then((module) => ({ default: module.SubAgentPage })));
const ProjectListPage = lazy(() => import("./ProjectListPage").then((module) => ({ default: module.ProjectListPage })));
const RecentDeviceSessionsPage = lazy(() => import("./RecentDeviceSessionsPage").then((module) => ({ default: module.RecentDeviceSessionsPage })));
const SessionListPage = lazy(() => import("./SessionListPage").then((module) => ({ default: module.SessionListPage })));
const ChatPage = lazy(() => import("./ChatPage").then((module) => ({ default: module.ChatPage })));

type ErrorBoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void logFrontend("error", "frontend render crashed", {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <main className="boot error-screen">
          <section>
            <p className="eyebrow">Code Mirror</p>
            <h1>Console crashed</h1>
            <p className="muted">The error was logged. Reload the page after fixing the data or connection issue.</p>
            <pre>{this.state.error.message}</pre>
            <button onClick={() => window.location.reload()}>Reload</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

function RouteLoader({ label }: { label: string }) {
  return (
    <Box className="boot-screen">
      <Loader />
      <Text c="dimmed">{label}</Text>
    </Box>
  );
}

export function Root() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/" element={<App />}>
              <Route index element={<Suspense fallback={<RouteLoader label="Loading..." />}><IndexPage /></Suspense>} />
              <Route path="inbox" element={<Suspense fallback={<RouteLoader label="Loading..." />}><InboxPage /></Suspense>} />
              <Route path="inbox/:deviceId/:kind/:interactionId" element={<Suspense fallback={<RouteLoader label="Loading..." />}><InboxInteractionPage /></Suspense>} />
              <Route path="shares" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SharesPage /></Suspense>} />
              <Route path="notifications" element={<Suspense fallback={<RouteLoader label="Loading..." />}><NotificationsPage /></Suspense>} />
              <Route path="devices/:deviceId/projects" element={<Suspense fallback={<RouteLoader label="Loading projects..." />}><ProjectListPage /></Suspense>} />
              <Route path="devices/:deviceId/recent" element={<Suspense fallback={<RouteLoader label="Loading recent sessions..." />}><RecentDeviceSessionsPage /></Suspense>} />
              <Route path="devices/:deviceId/projects/:projectId/sessions" element={<Suspense fallback={<RouteLoader label="Loading sessions..." />}><SessionListPage /></Suspense>} />
              <Route path="devices/:deviceId/projects/:projectId/sessions/:sessionId" element={<Suspense fallback={<RouteLoader label="Loading messages..." />}><ChatPage /></Suspense>} />
              <Route path="devices/:deviceId/projects/:projectId/sessions/:sessionId/todos" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SessionTodosPage /></Suspense>} />
              <Route path="devices/:deviceId/projects/:projectId/sessions/:sessionId/tools/:messageId/:partId" element={<Suspense fallback={<RouteLoader label="Loading..." />}><ToolDetailPage /></Suspense>} />
              <Route path="devices/:deviceId/projects/:projectId/sessions/:sessionId/subagents/:subAgentSessionId" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SubAgentPage /></Suspense>} />
              <Route path="sessions/:sessionId/*" element={<LegacySessionRedirect />} />
            </Route>
            <Route path="/admin" element={<RequireAdmin><Suspense fallback={<RouteLoader label="Loading admin..." />}><AdminPage /></Suspense></RequireAdmin>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </AppErrorBoundary>
  );
}

function LegacySessionRedirect() {
  const { sessionId, "*": wildcard = "" } = useParams();
  const navigate = useNavigate();
  const resolvedRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (resolvedRef.current || !sessionId) return;
    resolvedRef.current = true;
    const suffix = parseLegacySessionSuffix(wildcard);
    resolveSession(sessionId)
      .then((session) => {
        const projectId = session.projectId;
        if (!projectId) {
          setError("This session is not associated with a project. Use a project-specific link or return to the dashboard.");
          return;
        }
        navigate(canonicalPathFromLegacySession(session.deviceId, projectId, session.id, suffix), { replace: true });
      })
      .catch(() => {
        setError("Session not found or you don't have access. It may have been deleted or the link is invalid.");
      });
  }, [sessionId, wildcard, navigate]);

  if (error) {
    return (
      <main className="boot error-screen">
        <section>
          <p className="eyebrow">Code Mirror</p>
          <h1>Session unavailable</h1>
          <p className="muted">{error}</p>
          <Button onClick={() => navigate("/", { replace: true })}>Back to dashboard</Button>
        </section>
      </main>
    );
  }

  return <RouteLoader label="Redirecting..." />;
}
