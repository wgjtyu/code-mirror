import { describe, expect, it } from "vitest";
import { mergePiSessionMetadata } from "./piSessionMetadata";

const baseSession = {
    id: "pis_1",
    deviceId: "dev_1",
    projectId: "proj_1",
    title: "Old title",
    createdAt: "2026-10-24T00:00:00Z",
    updatedAt: "2026-10-24T01:00:00Z",
    lastActivityTime: Date.parse("2026-10-24T01:00:00Z"),
    directory: "pi-project:proj_1",
};

const baseRef = {
    deviceId: "dev_1",
    projectId: "proj_1",
    projectPath: "pi-project:proj_1",
    sessionId: "pis_1",
};

describe("mergePiSessionMetadata", () => {
    it("updates title and activity from a newer index ref", () => {
        const sessions = [{ ...baseSession }];
        const merged = mergePiSessionMetadata(sessions, [{
            ...baseRef,
            title: "New title",
            modifiedAt: "2026-10-24T02:00:00Z",
        }]);
        expect(merged).not.toBe(sessions);
        expect(merged[0]).toMatchObject({
            id: "pis_1",
            title: "New title",
            updatedAt: "2026-10-24T02:00:00Z",
            lastActivityTime: Date.parse("2026-10-24T02:00:00Z"),
        });
    });

    it("keeps newer existing activity but still applies a rename", () => {
        const sessions = [{ ...baseSession }];
        const merged = mergePiSessionMetadata(sessions, [{
            ...baseRef,
            title: "Renamed",
            modifiedAt: "2026-10-23T23:00:00Z",
        }]);
        expect(merged[0].title).toBe("Renamed");
        expect(merged[0].updatedAt).toBe("2026-10-24T01:00:00Z");
        expect(merged[0].lastActivityTime).toBe(Date.parse("2026-10-24T01:00:00Z"));
    });

    it("fills a missing createdAt without overwriting an existing one", () => {
        const withoutCreated = [{ ...baseSession, createdAt: undefined }];
        const filled = mergePiSessionMetadata(withoutCreated, [{
            ...baseRef,
            createdAt: "2026-10-20T00:00:00Z",
        }]);
        expect(filled[0].createdAt).toBe("2026-10-20T00:00:00Z");

        const existing = [{ ...baseSession, createdAt: "2026-10-21T00:00:00Z" }];
        const kept = mergePiSessionMetadata(existing, [{
            ...baseRef,
            createdAt: "2026-10-20T00:00:00Z",
        }]);
        expect(kept[0].createdAt).toBe("2026-10-21T00:00:00Z");
    });

    it("ignores unknown sessions and sessions from another device", () => {
        const unknown = [{ ...baseSession, id: "pis_other" }];
        const otherDevice = [{ ...baseSession, deviceId: "dev_2" }];
        const ref = [{ ...baseRef, title: "New title", modifiedAt: "2026-10-24T02:00:00Z" }];
        expect(mergePiSessionMetadata(unknown, ref)).toBe(unknown);
        expect(mergePiSessionMetadata(otherDevice, ref)).toBe(otherDevice);
    });

    it("does not insert missing sessions and preserves identity on no-op refs", () => {
        const sessions = [{ ...baseSession }];
        expect(mergePiSessionMetadata(sessions, [{
            ...baseRef,
            sessionId: "pis_missing",
            title: "Missing",
        }])).toBe(sessions);
        expect(mergePiSessionMetadata(sessions, [{
            ...baseRef,
            title: "Old title",
            modifiedAt: baseSession.updatedAt,
        }])).toBe(sessions);
    });
});
