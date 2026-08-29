export type InteractionKind = "permission" | "pi-approval" | "question";

export type InteractionIdentity = {
    backend: "opencode" | "pi";
    deviceId: string;
    projectPath: string;
    sessionId: string;
    kind: InteractionKind;
    id: string;
};

export type InteractionIdentityItem = {
    id: string;
    deviceId: string;
    projectPath: string;
    sessionID?: string;
    sessionId?: string;
};

export function interactionIdentityForItem(kind: InteractionKind, item: InteractionIdentityItem): InteractionIdentity {
    return {
        backend: kind === "pi-approval" ? "pi" : "opencode",
        deviceId: item.deviceId,
        projectPath: item.projectPath,
        sessionId: item.sessionId || item.sessionID || "",
        kind,
        id: item.id,
    };
}

export function interactionCompositeKey(identity: InteractionIdentity): string {
    return [
        identity.backend,
        identity.deviceId || "_",
        identity.projectPath || "_",
        identity.sessionId || "_",
        identity.kind,
        identity.id || "_",
    ].map(encodeURIComponent).join(":");
}

export function interactionCompositeKeyForItem(kind: InteractionKind, item: InteractionIdentityItem): string {
    return interactionCompositeKey(interactionIdentityForItem(kind, item));
}

export function interactionBusyKeyMatches(value: string | undefined, kind: InteractionKind, item: InteractionIdentityItem): boolean {
    return value === interactionCompositeKeyForItem(kind, item) || value === item.id;
}

export function parseInteractionCompositeKey(key: string): InteractionIdentity | undefined {
    const parts = key.split(":");
    if (parts.length !== 6) return undefined;
    try {
        const [backend, deviceId, projectPath, sessionId, kind, id] = parts.map(decodeURIComponent);
        if ((backend !== "opencode" && backend !== "pi")
            || (kind !== "permission" && kind !== "pi-approval" && kind !== "question")
            || !deviceId || deviceId === "_" || !id || id === "_") return undefined;
        if ((backend === "pi") !== (kind === "pi-approval")) return undefined;
        return {
            backend,
            deviceId,
            projectPath: projectPath === "_" ? "" : projectPath,
            sessionId: sessionId === "_" ? "" : sessionId,
            kind,
            id,
        };
    } catch {
        return undefined;
    }
}
