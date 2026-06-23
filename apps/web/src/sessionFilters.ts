import { Session } from "./api";

export function isSubAgentSession(session: Session) {
  return Boolean(session.parentID || session.parentId || session.parent_id);
}

export function displaySessions(sessions: Session[]) {
  return sessions.filter((session) => !isSubAgentSession(session));
}
