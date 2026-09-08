export type PiSessionActivity = {
    userId: string;
    deviceId: string;
    projectId?: string;
    sessionId?: string;
    epoch?: string;
    sequence?: number;
    status?: "busy" | "idle";
    reset?: boolean;
};

const listeners = new Set<(event: PiSessionActivity) => void>();

// Ephemeral invalidations only; authorized history remains the source of content.
export function publishPiSessionActivity(event: PiSessionActivity): void {
    for (const listener of listeners) listener(event);
}

export function subscribePiSessionActivity(listener: (event: PiSessionActivity) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
