import { normalizeTimestamp } from "./sessionActivity";

// PiSessionMetadataRef is the browser-facing subset of a pushed Pi status
// index ref. Cloud has already authorized and canonicalized the session ID.
export type PiSessionMetadataRef = {
    deviceId: string;
    projectId: string;
    projectPath: string;
    sessionId: string;
    title?: string;
    createdAt?: string;
    modifiedAt?: string;
};

export type PiSessionMetadataEvent = {
    userId: string;
    deviceId: string;
    epoch: string;
    sequence: number;
    refs: PiSessionMetadataRef[];
};

type MetadataTarget = {
    id: string;
    deviceId?: string;
    projectId?: string;
    projectID?: string;
    title?: string;
    createdAt?: string;
    updatedAt?: string;
    lastActivityTime?: number;
    directory?: string;
    time?: unknown;
};

const listeners = new Set<(event: PiSessionMetadataEvent) => void>();

// Metadata pushes are harmless invalidations: they only update already
// authorized cards and never add sessions or change grants.
export function publishPiSessionMetadata(event: PiSessionMetadataEvent): void {
    if (!event.refs.length) return;
    for (const listener of listeners) listener(event);
}

export function subscribePiSessionMetadata(
    listener: (event: PiSessionMetadataEvent) => void,
): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

// mergePiSessionMetadata updates matching cards in place. It never inserts a
// card: discovery still belongs to the authoritative catalog so preference,
// grant and pagination semantics stay centralized in Cloud.
export function mergePiSessionMetadata<T extends MetadataTarget>(
    sessions: T[],
    refs: PiSessionMetadataRef[],
): T[] {
    if (sessions.length === 0 || refs.length === 0) return sessions;
    const refsBySession = new Map<string, PiSessionMetadataRef>();
    for (const ref of refs) {
        if (ref.sessionId) refsBySession.set(ref.sessionId, ref);
    }
    if (refsBySession.size === 0) return sessions;
    let changed = false;
    const next = sessions.map((session) => {
        const ref = refsBySession.get(session.id);
        if (!ref) return session;
        // SessionResource carries deviceId; project catalog sessions rely on the
        // globally unique canonical session ID instead.
        if (session.deviceId && session.deviceId !== ref.deviceId) return session;
        const merged = mergeOne(session, ref);
        if (merged !== session) changed = true;
        return merged;
    });
    return changed ? next : sessions;
}

function mergeOne<T extends MetadataTarget>(
    session: T,
    ref: PiSessionMetadataRef,
): T {
    const patch: Partial<MetadataTarget> = {};
    const time = isRecord(session.time) ? { ...session.time } : undefined;
    let timeChanged = false;

    const modifiedAt = validTimestampString(ref.modifiedAt);
    const modifiedTime = normalizeTimestamp(ref.modifiedAt);
    const currentActivity = session.lastActivityTime
        ?? normalizeTimestamp(session.updatedAt)
        ?? normalizeTimestamp(time?.updated)
        ?? normalizeTimestamp(time?.created);
    if (
        modifiedAt &&
        modifiedTime !== undefined &&
        (currentActivity === undefined || modifiedTime >= currentActivity)
    ) {
        if (session.updatedAt !== modifiedAt) patch.updatedAt = modifiedAt;
        if (session.lastActivityTime !== modifiedTime) patch.lastActivityTime = modifiedTime;
        if (time && time.updated !== modifiedTime) {
            time.updated = modifiedTime;
            timeChanged = true;
        }
    }

    const createdAt = validTimestampString(ref.createdAt);
    if (createdAt && !session.createdAt) {
        patch.createdAt = createdAt;
        const createdTime = normalizeTimestamp(createdAt);
        if (time && createdTime !== undefined && time.created === undefined) {
            time.created = createdTime;
            timeChanged = true;
        }
    }

    // A rename can arrive without a newer modifiedAt. The pushed index is a
    // complete replacement, so its non-empty title is authoritative.
    const title = ref.title?.trim();
    if (title && title !== session.title) patch.title = title;

    if (ref.projectId) {
        if ("projectId" in session && session.projectId !== ref.projectId) {
            patch.projectId = ref.projectId;
        }
        if ("projectID" in session && session.projectID !== ref.projectId) {
            patch.projectID = ref.projectId;
        }
    }
    if (ref.projectPath && session.directory !== ref.projectPath) {
        patch.directory = ref.projectPath;
    }
    if (timeChanged) patch.time = time;

    if (Object.keys(patch).length === 0) return session;
    return { ...session, ...patch } as T;
}

function validTimestampString(value?: string): string | undefined {
    if (!value) return undefined;
    return normalizeTimestamp(value) === undefined ? undefined : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
