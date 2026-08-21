type PiPromptCursor = { epoch: string; sequence: number };
type PiPromptSubmission = { token: symbol; accepted: boolean };

const promptSubmissions = new Map<string, PiPromptSubmission>();
const completionFloors = new Map<string, PiPromptCursor>();
const promptGenerations = new Map<string, number>();

function promptKey(userId: string, deviceId: string, sessionId: string): string {
  return JSON.stringify([userId, deviceId, sessionId]);
}

export function beginPiPromptSubmission(userId: string, deviceId: string, sessionId: string): symbol {
  const token = Symbol(sessionId);
  const key = promptKey(userId, deviceId, sessionId);
  promptSubmissions.set(key, { token, accepted: false });
  promptGenerations.set(key, (promptGenerations.get(key) || 0) + 1);
  return token;
}

export function endPiPromptSubmission(userId: string, deviceId: string, sessionId: string, token: symbol): void {
  const key = promptKey(userId, deviceId, sessionId);
  if (promptSubmissions.get(key)?.token === token) promptSubmissions.delete(key);
}

export function acceptPiPromptSubmission(userId: string, deviceId: string, sessionId: string, token: symbol): void {
  const submission = promptSubmissions.get(promptKey(userId, deviceId, sessionId));
  if (submission?.token === token) submission.accepted = true;
}

export function acceptedPiPromptSubmission(userId: string, deviceId: string, sessionId: string): symbol | undefined {
  const submission = promptSubmissions.get(promptKey(userId, deviceId, sessionId));
  return submission?.accepted ? submission.token : undefined;
}

export function settlePiPromptSubmission(userId: string, deviceId: string, sessionId: string, token: symbol, cursor: PiPromptCursor): boolean {
  const key = promptKey(userId, deviceId, sessionId);
  if (promptSubmissions.get(key)?.token !== token) return false;
  promptSubmissions.delete(key);
  completionFloors.set(key, cursor);
  return true;
}

export function isPiPromptSubmissionInFlight(userId: string, deviceId: string, sessionId: string): boolean {
  return promptSubmissions.has(promptKey(userId, deviceId, sessionId));
}

export function piPromptGeneration(userId: string, deviceId: string, sessionId: string): number {
  return promptGenerations.get(promptKey(userId, deviceId, sessionId)) || 0;
}

export function isPiCompletionAfterFloor(userId: string, deviceId: string, sessionId: string, cursor: PiPromptCursor): boolean {
  const floor = completionFloors.get(promptKey(userId, deviceId, sessionId));
  return !floor || floor.epoch !== cursor.epoch || cursor.sequence > floor.sequence;
}
