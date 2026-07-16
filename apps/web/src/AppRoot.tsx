import { Component, ErrorInfo, lazy, ReactNode, Suspense } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { Box, Loader, Text } from "@mantine/core";
import { logFrontend } from "./api";
import { AuthProvider, RequireAdmin } from "./auth";
import { App } from "./App";

const AdminPage = lazy(() => import("./AdminPage").then((module) => ({ default: module.AdminPage })));
const IndexPage = lazy(() => import("./IndexPage").then((module) => ({ default: module.IndexPage })));
const InboxPage = lazy(() => import("./InboxPage").then((module) => ({ default: module.InboxPage })));
const SharesPage = lazy(() => import("./SharesPage").then((module) => ({ default: module.SharesPage })));
const NotificationsPage = lazy(() => import("./NotificationsPage").then((module) => ({ default: module.NotificationsPage })));
const SessionTodosPage = lazy(() => import("./SessionTodosPage").then((module) => ({ default: module.SessionTodosPage })));
const ToolDetailPage = lazy(() => import("./ToolDetailPage").then((module) => ({ default: module.ToolDetailPage })));
const SubAgentPage = lazy(() => import("./SubAgentPage").then((module) => ({ default: module.SubAgentPage })));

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
              <Route path="shares" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SharesPage /></Suspense>} />
              <Route path="notifications" element={<Suspense fallback={<RouteLoader label="Loading..." />}><NotificationsPage /></Suspense>} />
              <Route path="sessions/:sessionId/todos" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SessionTodosPage /></Suspense>} />
              <Route path="sessions/:sessionId/tools/:messageId/:partId" element={<Suspense fallback={<RouteLoader label="Loading..." />}><ToolDetailPage /></Suspense>} />
              <Route path="sessions/:sessionId/subagents/:subAgentSessionId" element={<Suspense fallback={<RouteLoader label="Loading..." />}><SubAgentPage /></Suspense>} />
            </Route>
            <Route path="/admin" element={<RequireAdmin><Suspense fallback={<RouteLoader label="Loading admin..." />}><AdminPage /></Suspense></RequireAdmin>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </AppErrorBoundary>
  );
}
