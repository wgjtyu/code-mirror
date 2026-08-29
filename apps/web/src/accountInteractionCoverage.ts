export type AccountInteractionBackend = "opencode" | "pi";

const coveredSources = new Set<string>();

function sourceKey(backend: AccountInteractionBackend, deviceId: string) {
    return `${backend}:${deviceId}`;
}

export function addAccountInteractionCoverage(backend: AccountInteractionBackend, deviceId: string) {
    if (deviceId) coveredSources.add(sourceKey(backend, deviceId));
}

export function removeAccountInteractionCoverage(backend: AccountInteractionBackend, deviceId: string) {
    coveredSources.delete(sourceKey(backend, deviceId));
}

export function clearAccountInteractionCoverage() {
    coveredSources.clear();
}

export function accountInteractionCovers(backend: AccountInteractionBackend, deviceId: string) {
    return coveredSources.has(sourceKey(backend, deviceId));
}
