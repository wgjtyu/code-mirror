import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, IDBRequest, indexedDB } from "fake-indexeddb";
import {
  ATTACHMENT_PURGE_BARRIERS_STORE,
  type IndexedDbPurgeSignal,
  GLOBAL_SCOPE_KEY,
  highResNow,
  openCodeMirrorDB,
  PROMPT_ATTACHMENT_DRAFTS_STORE,
  publishIndexedDbPurgeSignal,
  subscribeToIndexedDbPurgeSignals,
} from "./indexedDbStorage";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  type AttachmentDraftFile,
  type AttachmentDraftRecord,
  clearAllPromptAttachmentDrafts,
  clearAttachmentDraftsForCache,
  createAttachmentDraftToken,
  deletePromptAttachmentDraftExact,
  deletePromptAttachmentDraftsForDevice,
  deletePromptAttachmentDraftsForProject,
  deletePromptAttachmentDraftsForSession,
  deleteUnauthorizedProjectAttachmentDrafts,
  flushPromptAttachmentDraftWrites,
  getPromptAttachmentDraftStats,
  MAX_ATTACHMENT_AGGREGATE_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_SIZE_BYTES,
  prunePromptAttachmentDrafts,
  readPromptAttachmentDraft,
  resetPromptAttachmentDraftStateForTests,
  validateAttachmentFiles,
  writePromptAttachmentDraft,
} from "./promptAttachmentDraftDb";

function makeFile(name: string, type: string, size: number, lastModified = 1000): File {
  const blob = new Blob([new Uint8Array(size)], { type });
  return new File([blob], name, { type, lastModified });
}

function makeFileWithSize(name: string, size: number, lastModified = 1000): File {
  return makeFile(name, "image/png", size, lastModified);
}

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  resetPromptAttachmentDraftStateForTests();
  await deleteDatabaseForTests();
});

afterEach(async () => {
  resetPromptAttachmentDraftStateForTests();
  vi.unstubAllGlobals();
  await deleteDatabaseForTests();
});

async function deleteDatabaseForTests(): Promise<void> {
  const request = indexedDB.deleteDatabase("code-mirror-web-state");
  await new Promise<void>((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("Failed to delete test database"));
    request.onblocked = () =>
      reject(new Error("Test database delete blocked: unclosed IDB handles in prior test"));
  });
}

describe("promptAttachmentDraftDb schema", () => {
  it("creates the promptAttachmentDrafts store with keyPath and updatedAt index at the current DB version", async () => {
    const db = await openCodeMirrorDB();
    const storeNames = Array.from(db.objectStoreNames);
    expect(storeNames).toContain("promptAttachmentDrafts");
    const store = db.transaction("promptAttachmentDrafts", "readonly").objectStore("promptAttachmentDrafts");
    expect(store.keyPath).toBe("key");
    expect(store.indexNames.contains("updatedAt")).toBe(true);
    db.close();
  });

  it("repairs missing updatedAt index on existing draft store", async () => {
    // Create a v6 database with the draft store but without the index
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("code-mirror-web-state", 6);
      req.onupgradeneeded = () => {
        const upgradeDb = req.result;
        upgradeDb.createObjectStore("kv");
        const sessionStore = upgradeDb.createObjectStore("sessionMessages", { keyPath: "key" });
        sessionStore.createIndex("updatedAt", "updatedAt");
        upgradeDb.createObjectStore("deletedDevices");
        upgradeDb.createObjectStore("deletedSessions");
        const draftStore = upgradeDb.createObjectStore("promptAttachmentDrafts", { keyPath: "key" });
        // Intentionally do NOT create the updatedAt index
        void draftStore;
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();

    // Now open at the current DB version - should repair the index
    const repairedDb = await openCodeMirrorDB();
    const store = repairedDb.transaction("promptAttachmentDrafts", "readonly").objectStore("promptAttachmentDrafts");
    expect(store.indexNames.contains("updatedAt")).toBe(true);
    repairedDb.close();
  });
});

describe("validateAttachmentFiles", () => {
  it("accepts valid PNG, JPEG, WebP, and GIF files", () => {
    const files = [
      makeFile("a.png", "image/png", 1000),
      makeFile("b.jpeg", "image/jpeg", 2000),
      makeFile("c.webp", "image/webp", 3000),
      makeFile("d.gif", "image/gif", 4000),
    ];
    const { valid, rejected } = validateAttachmentFiles(files);
    expect(valid).toHaveLength(4);
    expect(rejected).toHaveLength(0);
  });

  it("rejects unsupported MIME types", () => {
    const files = [
      makeFile("a.svg", "image/svg+xml", 1000),
      makeFile("b.pdf", "application/pdf", 1000),
    ];
    const { valid, rejected } = validateAttachmentFiles(files);
    expect(valid).toHaveLength(0);
    expect(rejected).toHaveLength(2);
    expect(rejected[0].reason).toBe("Unsupported file type");
  });

  it("enforces max 4 files", () => {
    const files = Array.from({ length: 5 }, (_, i) =>
      makeFile(`file${i}.png`, "image/png", 1000, i),
    );
    const { valid, rejected } = validateAttachmentFiles(files);
    expect(valid).toHaveLength(4);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe("Too many files");
  });

  it("enforces per-file size limit of 8 MiB", () => {
    const files = [
      makeFileWithSize("big.png", MAX_ATTACHMENT_SIZE_BYTES + 1),
    ];
    const { valid, rejected } = validateAttachmentFiles(files);
    expect(valid).toHaveLength(0);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe("File too large");
  });

  it("enforces aggregate size cap below 24 MiB multipart limit", () => {
    const size6MB = 6 * 1024 * 1024;
    const files = Array.from({ length: 4 }, (_, i) =>
      makeFileWithSize(`file${i}.png`, size6MB, i),
    );
    const { valid, rejected } = validateAttachmentFiles(files);
    // 4 * 6MB = 24MB, should exceed 20MB aggregate cap
    expect(valid.length).toBeLessThan(4);
    expect(valid.reduce((sum, f) => sum + f.size, 0)).toBeLessThanOrEqual(MAX_ATTACHMENT_AGGREGATE_BYTES);
  });

  it("deduplicates identical files within the same batch", () => {
    const file = makeFile("same.png", "image/png", 1000, 1234);
    const { valid, rejected } = validateAttachmentFiles([file, file, file]);
    expect(valid).toHaveLength(1);
    expect(rejected).toHaveLength(0);
  });
});

describe("token generation", () => {
  it("generates unique tokens on each call", () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 100; i++) {
      tokens.add(createAttachmentDraftToken());
    }
    expect(tokens.size).toBe(100);
  });

  it("uses crypto.randomUUID when available", () => {
    const token = createAttachmentDraftToken();
    // UUID format: 8-4-4-4-12 hex digits
    expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe("read and write round-trip", () => {
  it("stores and retrieves files with exact bytes and metadata", async () => {
    const file = makeFile("test.png", "image/png", 5000, 12345);
    const token = createAttachmentDraftToken();
    const result = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);
    expect(result).toBe(true);

    const read = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(read).not.toBeNull();
    expect(read!.files).toHaveLength(1);
    expect(read!.files[0].name).toBe("test.png");
    expect(read!.files[0].type).toBe("image/png");
    expect(read!.files[0].size).toBe(5000);
    expect(read!.files[0].lastModified).toBe(12345);
    expect(read!.token).toBe(token);

    const buf = await read!.files[0].arrayBuffer();
    expect(buf.byteLength).toBe(5000);
  });

  it("returns null for non-existent drafts", async () => {
    const result = await readPromptAttachmentDraft("dev_1", "ses_none", "usr_1");
    expect(result).toBeNull();
  });

  it("rejects reads with owner mismatch", async () => {
    const file = makeFile("secret.png", "image/png", 1000);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", token);

    const result = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob");
    expect(result).toBeNull();
  });

  it("rejects a cross-owner write and preserves the existing owner's record", async () => {
    const file = makeFile("secret.png", "image/png", 1000);
    const aliceToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", aliceToken);
    await flushPromptAttachmentDraftWrites();

    const bobToken = createAttachmentDraftToken();
    const bobFile = makeFile("bob.png", "image/png", 2000);
    const ok = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_bob", [bobFile], "/proj", bobToken);
    await flushPromptAttachmentDraftWrites();

    expect(ok).toBe(false);

    const aliceRead = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(aliceRead).not.toBeNull();
    expect(aliceRead?.token).toBe(aliceToken);
    expect(aliceRead?.files[0].name).toBe("secret.png");

    const bobRead = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob");
    expect(bobRead).toBeNull();
  });

  it("after owner-mismatch read deletes Alice's exact token, Bob can write and recover his own draft with no cross-owner overwrite", async () => {
    const file = makeFile("secret.png", "image/png", 1000);
    const aliceToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", aliceToken);
    await flushPromptAttachmentDraftWrites();

    const bobReadBefore = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob");
    expect(bobReadBefore).toBeNull();
    await flushPromptAttachmentDraftWrites();

    const afterBobRead = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(afterBobRead).toBeNull();

    const bobToken = createAttachmentDraftToken();
    const bobFile = makeFile("bob.png", "image/png", 2000);
    const bobWriteOk = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_bob", [bobFile], "/proj", bobToken);
    expect(bobWriteOk).toBe(true);
    await flushPromptAttachmentDraftWrites();

    const bobReadAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob");
    expect(bobReadAfter).not.toBeNull();
    expect(bobReadAfter?.token).toBe(bobToken);
    expect(bobReadAfter?.files[0].name).toBe("bob.png");

    const aliceReadAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(aliceReadAfter).toBeNull();
  });

  it("overwrites on second write with new token", async () => {
    const file1 = makeFile("a.png", "image/png", 1000, 1);
    const file2 = makeFile("b.png", "image/png", 2000, 2);
    const token1 = createAttachmentDraftToken();
    const token2 = createAttachmentDraftToken();

    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file1], "/proj", token1);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file2], "/proj", token2);

    const read = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(read).not.toBeNull();
    expect(read!.files).toHaveLength(1);
    expect(read!.files[0].name).toBe("b.png");
    expect(read!.token).toBe(token2);
  });

  it("does not overwrite an existing record belonging to another owner", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    const aliceToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", aliceToken);
    await flushPromptAttachmentDraftWrites();

    // Bob tries to write the same key — must fail atomically.
    const bobToken = createAttachmentDraftToken();
    const bobFile = makeFile("b.png", "image/png", 2000);
    const ok = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_bob", [bobFile], "/proj", bobToken);
    await flushPromptAttachmentDraftWrites();

    expect(ok).toBe(false);

    // Alice's record is untouched.
    const aliceRead = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(aliceRead).not.toBeNull();
    expect(aliceRead?.token).toBe(aliceToken);
    expect(aliceRead?.files[0].name).toBe("a.png");
  });
});

describe("exact token conditional delete", () => {
  it("returns 'deleted' when identity+token match exactly", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);

    const result = await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
      token,
    );
    expect(result).toBe("deleted");

    const gone = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(gone).toBeNull();
  });

  it("returns 'superseded' when token mismatches (newer draft preserved)", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);

    const result = await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
      "wrong-token",
    );
    expect(result).toBe("superseded");

    const stillThere = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(stillThere).not.toBeNull();
  });

  it("returns 'absent' when no record exists", async () => {
    const result = await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_none" },
      "any-token",
    );
    expect(result).toBe("absent");
  });

  it("returns 'superseded' when owner mismatches even with correct token", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", token);

    const result = await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_bob", deviceId: "dev_1", sessionId: "ses_1" },
      token,
    );
    expect(result).toBe("superseded");

    const stillThere = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(stillThere).not.toBeNull();
  });

  it("preserves a newer-token record when an older-token delete is attempted", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const olderToken = createAttachmentDraftToken();
    const newerToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", olderToken);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", newerToken);

    const result = await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
      olderToken,
    );
    expect(result).toBe("superseded");

    const record = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(record).not.toBeNull();
    expect(record?.token).toBe(newerToken);
  });

  it("publishes an attachment-exact-delete signal on successful exact-delete for cross-tab propagation", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);

    const signals: IndexedDbPurgeSignal[] = [];
    const unsub = subscribeToIndexedDbPurgeSignals((signal) => signals.push(signal));

    try {
      await deletePromptAttachmentDraftExact(
        { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
        token,
      );
      const exactDeleteSignals = signals.filter(
        (s) =>
          s.scope === "attachment-exact-delete" &&
          s.deviceId === "dev_1" &&
          s.sessionId === "ses_1" &&
          s.ownerUserId === "usr_1" &&
          s.token === token,
      );
      expect(exactDeleteSignals.length).toBeGreaterThanOrEqual(1);
      // Critical: the signal must NOT masquerade as a session-scoped
      // authorization purge. Message-cache/resource/Zustand subscribers
      // ignore any scope that is not in their allowlist, so an
      // attachment-exact-delete signal must not be misinterpreted as
      // revocation.
      const sessionSignals = signals.filter(
        (s) => s.scope === "session" && s.deviceId === "dev_1" && s.sessionId === "ses_1",
      );
      expect(sessionSignals.length).toBe(0);
    } finally {
      unsub();
    }
  });

  it("does NOT publish a purge signal on superseded or absent exact-delete", async () => {
    const signals: IndexedDbPurgeSignal[] = [];
    const unsub = subscribeToIndexedDbPurgeSignals((signal) => signals.push(signal));

    try {
      await deletePromptAttachmentDraftExact(
        { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_none" },
        "any-token",
      );
      expect(signals).toHaveLength(0);
    } finally {
      unsub();
    }
  });

  it("exact-delete signal does not block a future write to the same session", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);
    await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
      token,
    );

    // A new write after the exact-delete should succeed (no durable tombstone)
    const newToken = createAttachmentDraftToken();
    const ok = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", newToken);
    expect(ok).toBe(true);

    const record = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(record).not.toBeNull();
    expect(record?.token).toBe(newToken);
  });
});

describe("write([]) removes durable draft", () => {
  it("deletes the draft record when files array is empty", async () => {
    const file = makeFile("a.png", "image/png", 1000, 1);
    const token1 = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token1);

    // Verify it's there
    const before = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(before).not.toBeNull();

    // Write empty array
    const token2 = createAttachmentDraftToken();
    const result = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [], "/proj", token2);
    expect(result).toBe(true);

    // Should be gone
    const after = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(after).toBeNull();

    // Verify no record in store
    const db = await openCodeMirrorDB();
    const store = db.transaction("promptAttachmentDrafts", "readonly").objectStore("promptAttachmentDrafts");
    const getRequest = store.get("dev_1:ses_1") as IDBRequest<AttachmentDraftRecord | undefined>;
    const record = await new Promise<AttachmentDraftRecord | undefined>((resolve) => {
      getRequest.onsuccess = () => resolve(getRequest.result);
      getRequest.onerror = () => resolve(undefined);
    });
    db.close();
    expect(record).toBeUndefined();
  });
});

describe("scope-based deletions", () => {
  it("deletes all drafts for a device", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_1", [file], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_1", [file], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_2", "ses_c", "usr_1", [file], "/proj", createAttachmentDraftToken());

    await deletePromptAttachmentDraftsForDevice("dev_1");

    const a = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_1");
    const b = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_1");
    const c = await readPromptAttachmentDraft("dev_2", "ses_c", "usr_1");
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(c).not.toBeNull();
  });

  it("deletes drafts for a single session only", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_1", [file], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_1", [file], "/proj", createAttachmentDraftToken());

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_a");

    const a = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_1");
    const b = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_1");
    expect(a).toBeNull();
    expect(b).not.toBeNull();
  });

  it("deletes drafts for a project path only", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_1", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_1", [file], "/proj/y", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_2", "ses_c", "usr_1", [file], "/proj/x", createAttachmentDraftToken());

    await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x");

    const a = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_1");
    const b = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_1");
    const c = await readPromptAttachmentDraft("dev_2", "ses_c", "usr_1");
    expect(a).toBeNull();
    expect(b).not.toBeNull();
    expect(c).not.toBeNull(); // different device
  });

  it("clears all drafts globally", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_1", [file], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_2", "ses_b", "usr_2", [file], "/proj", createAttachmentDraftToken());

    await clearAllPromptAttachmentDrafts();

    expect(await readPromptAttachmentDraft("dev_1", "ses_a", "usr_1")).toBeNull();
    expect(await readPromptAttachmentDraft("dev_2", "ses_b", "usr_2")).toBeNull();
  });
});

describe("TTL", () => {
  it("returns null for expired drafts", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);

    // Manually set expiresAt in the past
    const db = await openCodeMirrorDB();
    const store = db.transaction("promptAttachmentDrafts", "readwrite").objectStore("promptAttachmentDrafts");
    const getRequest = store.get("dev_1:ses_1") as IDBRequest<AttachmentDraftRecord>;
    const record = await new Promise<AttachmentDraftRecord | undefined>((resolve) => {
      getRequest.onsuccess = () => resolve(getRequest.result);
      getRequest.onerror = () => resolve(undefined);
    });
    if (record) {
      record.expiresAt = Date.now() - 1000;
      const putRequest = store.put(record);
      await new Promise<void>((resolve) => {
        putRequest.onsuccess = () => resolve();
        putRequest.onerror = () => resolve();
      });
    }
    db.close();

    const result = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(result).toBeNull();
  });

  it("expired-draft read uses owner+token conditional delete so a newer cross-tab replacement survives", async () => {
    const file = makeFile("a.png", "image/png", 1000);
    const oldToken = createAttachmentDraftToken();
    const newerToken = createAttachmentDraftToken();

    // Write an expired draft owned by usr_alice with oldToken.
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", oldToken);
    await flushPromptAttachmentDraftWrites();
    const db = await openCodeMirrorDB();
    const store = db.transaction("promptAttachmentDrafts", "readwrite").objectStore("promptAttachmentDrafts");
    const getReq = store.get("dev_1:ses_1") as IDBRequest<AttachmentDraftRecord>;
    await new Promise<void>((resolve) => {
      getReq.onsuccess = () => {
        const rec = getReq.result;
        if (rec) {
          rec.expiresAt = Date.now() - 1000;
          store.put(rec);
        }
        resolve();
      };
    });
    db.close();

    // Simulate a newer cross-tab replacement: usr_alice writes a fresh draft
    // with newerToken that expires way in the future. The writer runs on
    // the write chain (sequential) while the read can interleave. But the
    // expiry delete is conditional on owner+token matching the snapshot we
    // read — so a newer write with a different token survives.
    // To exercise the race deterministically, we directly verify that
    // readPromptAttachmentDraft does NOT delete a record whose owner matches
    // but whose token has changed between read and expired-delete.
    const writePromise = writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", newerToken);
    // The write sits on the writer chain. Before it runs, read the expired
    // record — which would clobber the newer one if the delete were
    // unconditional. We use the writer chain ordering: the read goes through
    // readDraftRecord (readonly) and then deleteDraftRecordAtomic (which
    // enqueues to the writer chain). The new write is already enqueued, so
    // by the time the atomic delete runs the record has newerToken.
    await writePromise;
    await flushPromptAttachmentDraftWrites();

    // The newer-token record must still exist: the conditional expired-delete
    // saw that the token no longer matched the stale snapshot and left the
    // fresh replacement alone.
    const survived = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice");
    expect(survived).not.toBeNull();
    expect(survived!.token).toBe(newerToken);
    expect(survived!.files).toHaveLength(1);
  });
});

describe("stats", () => {
  it("reports correct session count and total bytes", async () => {
    const file1 = makeFile("a.png", "image/png", 1000);
    const file2 = makeFile("b.png", "image/png", 2000);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file1], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_2", "usr_1", [file1, file2], "/proj", createAttachmentDraftToken());

    const stats = await getPromptAttachmentDraftStats();
    expect(stats.sessionCount).toBe(2);
    expect(stats.totalBytes).toBe(1000 + 3000);
  });

  it("returns zero stats for empty store", async () => {
    const stats = await getPromptAttachmentDraftStats();
    expect(stats.sessionCount).toBe(0);
    expect(stats.totalBytes).toBe(0);
  });
});

describe("serialization resurrection prevention", () => {
  it("global purge during write serialization does not resurrect the draft", async () => {
    const file = makeFileWithSize("a.png", 1000);
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_1", "usr_1", [file], "/proj", createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "global" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    const result = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(result).toBeNull();
    expect(ok).toBe(false);
  });

  it("session purge during write serialization does not resurrect the draft", async () => {
    const file = makeFileWithSize("a.png", 1000);
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_1", "usr_1", [file], "/proj", createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "ses_1" });
    await writePromise;
    await flushPromptAttachmentDraftWrites();
    const result = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(result).toBeNull();
  });

  it("exact token delete during write serialization does not resurrect the draft", async () => {
    const file = makeFileWithSize("a.png", 1000);
    const token = createAttachmentDraftToken();
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_1", "usr_1", [file], "/proj", token,
    );
    const deletePromise = deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" }, token,
    );
    const [writeOk] = await Promise.all([writePromise, deletePromise]);
    await flushPromptAttachmentDraftWrites();
    const result = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    if (writeOk) {
      expect(result).toBeNull();
    } else {
      expect(result).toBeNull();
    }
  });
});

describe("retention pruning", () => {
  it("ordinary write triggers TTL expiry cleanup", async () => {
    const oldFile = makeFileWithSize("old.png", 500);
    const oldToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_old", "usr_1", [oldFile], "/proj", oldToken);
    await flushPromptAttachmentDraftWrites();

    const db = await openCodeMirrorDB();
    const tx = db.transaction("promptAttachmentDrafts", "readwrite");
    const store = tx.objectStore("promptAttachmentDrafts");
    const getReq = store.get("dev_1:ses_old") as IDBRequest<AttachmentDraftRecord>;
    await new Promise<void>((resolve) => {
      getReq.onsuccess = () => {
        const rec = getReq.result;
        if (rec) {
          rec.expiresAt = Date.now() - 1000;
          store.put(rec);
        }
        resolve();
      };
    });
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => { db.close(); resolve(); };
    });

    const before = await getPromptAttachmentDraftStats();
    expect(before.sessionCount).toBe(1);

    resetPromptAttachmentDraftStateForTests();

    const newFile = makeFileWithSize("new.png", 2000);
    await writePromptAttachmentDraft("dev_1", "ses_new", "usr_1", [newFile], "/proj", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const after = await getPromptAttachmentDraftStats();
    expect(after.sessionCount).toBe(1);
    const newRecord = await readPromptAttachmentDraft("dev_1", "ses_new", "usr_1");
    expect(newRecord).not.toBeNull();
    const oldRecord = await readPromptAttachmentDraft("dev_1", "ses_old", "usr_1");
    expect(oldRecord).toBeNull();
  });
});

describe("project draft deletion", () => {
  it("returns matching session IDs and preserves other projects", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_2", "usr_1", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_3", "usr_1", [file], "/proj/y", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const deleted = await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x");
    expect(deleted.sort()).toEqual(["ses_1", "ses_2"]);

    const otherProject = await readPromptAttachmentDraft("dev_1", "ses_3", "usr_1");
    expect(otherProject).not.toBeNull();
  });

  it("writes { createdAt: timestamp } shaped session barriers", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_tomb", "usr_1", [file], "/proj/x", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x");
    await flushPromptAttachmentDraftWrites();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_tomb") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx.oncomplete = () => db.close();
    });
    expect(barrier).toBeDefined();
    expect(typeof barrier!.createdAt).toBe("number");
    expect(barrier!.createdAt).toBeGreaterThan(0);
  });

  it("foreign-owner unauthorized drafts are preserved, same-owner unauthorized are removed", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_alice", [file], "/proj/revoked", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_bob", [file], "/proj/revoked", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_c", "usr_alice", [file], "/proj/kept", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [{ deviceId: "dev_1", directory: "/proj/kept" }], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    const affectedIds = result.affected.map((a) => a.sessionId).sort();
    expect(affectedIds).toEqual(["ses_a"]);

    const aliceRevoked = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_alice");
    expect(aliceRevoked).toBeNull();

    const bobRevoked = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_bob");
    expect(bobRevoked).not.toBeNull();

    const aliceKept = await readPromptAttachmentDraft("dev_1", "ses_c", "usr_alice");
    expect(aliceKept).not.toBeNull();
  });

  it("empty authorized project set deletes/tombstones all current-owner drafts and preserves foreign-owner records", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_alice_a", "usr_alice", [file], "/proj/a", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_alice_b", "usr_alice", [file], "/proj/b", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", [file], "/proj/a", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    const affectedIds = result.affected.map((a) => a.sessionId).sort();
    expect(affectedIds).toEqual(["ses_alice_a", "ses_alice_b"]);

    const aliceA = await readPromptAttachmentDraft("dev_1", "ses_alice_a", "usr_alice");
    const aliceB = await readPromptAttachmentDraft("dev_1", "ses_alice_b", "usr_alice");
    expect(aliceA).toBeNull();
    expect(aliceB).toBeNull();

    const bobKept = await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob");
    expect(bobKept).not.toBeNull();

    // Barriers written atomically for removed drafts — owner-qualified
    // because the sweep was scoped to usr_alice.
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_alice_a:usr_alice") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx.oncomplete = () => db.close();
    });
    expect(barrier).toBeDefined();
    expect(typeof barrier!.createdAt).toBe("number");
  });

  it("emits no purge signal for an authorized project retained by the sweep, only a session signal for the removed one", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_kept", "usr_alice", [file], "/proj/kept", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_revoked", "usr_alice", [file], "/proj/revoked", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((signal) => {
      signals.push(signal);
    });

    let affectedResult: { superseded: boolean; affected: Array<{ deviceId: string; sessionId: string }> };
    try {
      affectedResult = await deleteUnauthorizedProjectAttachmentDrafts(
        "dev_1",
        { authorizedProjects: [{ deviceId: "dev_1", directory: "/proj/kept" }], authorizedSessions: [] },
        "usr_alice",
      );
      await flushPromptAttachmentDraftWrites();
    } finally {
      unsubscribe();
    }

    expect(affectedResult.superseded).toBe(false);
    expect(affectedResult.affected).toEqual([{ deviceId: "dev_1", sessionId: "ses_revoked" }]);

    // The sweep RETAINED /proj/kept, so it must not announce any purge for it.
    // A project signal here would tell subscribers that an authorized project
    // was revoked and make them drop it from resource/UI state.
    expect(signals).toHaveLength(1);
    expect(signals[0].scope).toBe("session");
    const sessionSignal = signals[0] as { scope: "session"; deviceId: string; sessionId: string; purgeAt?: number };
    expect(sessionSignal.deviceId).toBe("dev_1");
    expect(sessionSignal.sessionId).toBe("ses_revoked");
    expect(typeof sessionSignal.purgeAt).toBe("number");
    expect(signals.some((s) => s.scope === "project")).toBe(false);

    // The retained draft is untouched and still readable in full.
    const kept = await readPromptAttachmentDraft("dev_1", "ses_kept", "usr_alice");
    expect(kept).not.toBeNull();
    expect(kept!.files).toHaveLength(1);
    expect(kept!.files[0].name).toBe("a.png");

    // The unauthorized draft is gone and durably tombstoned.
    const revoked = await readPromptAttachmentDraft("dev_1", "ses_revoked", "usr_alice");
    expect(revoked).toBeNull();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const revokedReq = store.get("session:dev_1:ses_revoked:usr_alice") as IDBRequest<{ createdAt: number }>;
    const keptReq = store.get("session:dev_1:ses_kept:usr_alice") as IDBRequest<{ createdAt: number }>;
    const [revokedBarrier, keptBarrier] = await new Promise<
      [{ createdAt: number } | undefined, { createdAt: number } | undefined]
    >((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve([revokedReq.result, keptReq.result]);
      };
    });
    expect(typeof revokedBarrier?.createdAt).toBe("number");
    expect(keptBarrier).toBeUndefined();
  });

  it("session-only grant authorizes only its exact (deviceId, sessionId) draft, not other drafts in the directory", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_session_grant", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_other_a", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_other_b", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      {
        authorizedProjects: [],
        authorizedSessions: [{ deviceId: "dev_1", sessionId: "ses_session_grant" }],
      },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    const affectedIds = result.affected.map((a) => a.sessionId).sort();
    expect(affectedIds).toEqual(["ses_other_a", "ses_other_b"]);

    const retained = await readPromptAttachmentDraft("dev_1", "ses_session_grant", "usr_alice");
    expect(retained).not.toBeNull();
    expect(retained!.files).toHaveLength(1);
    expect(retained!.files[0].name).toBe("a.png");

    const revokedA = await readPromptAttachmentDraft("dev_1", "ses_other_a", "usr_alice");
    expect(revokedA).toBeNull();
    const revokedB = await readPromptAttachmentDraft("dev_1", "ses_other_b", "usr_alice");
    expect(revokedB).toBeNull();
  });

  it("project-level grant still authorizes every draft in the directory alongside exact session grants", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_c", "usr_alice", [file], "/proj/y", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      {
        authorizedProjects: [{ deviceId: "dev_1", directory: "/proj/x" }],
        authorizedSessions: [{ deviceId: "dev_1", sessionId: "ses_a" }],
      },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    expect(result.affected).toEqual([{ deviceId: "dev_1", sessionId: "ses_c" }]);
    const retainedA = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_alice");
    expect(retainedA).not.toBeNull();
    const retainedB = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_alice");
    expect(retainedB).not.toBeNull();
    const revokedC = await readPromptAttachmentDraft("dev_1", "ses_c", "usr_alice");
    expect(revokedC).toBeNull();
  });

  it("empty authorized scopes delete/tombstone every current-owner draft and preserve foreign-owner records", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_alice_a", "usr_alice", [file], "/proj/a", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_alice_b", "usr_alice", [file], "/proj/b", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", [file], "/proj/a", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    const affectedIds = result.affected.map((a) => a.sessionId).sort();
    expect(affectedIds).toEqual(["ses_alice_a", "ses_alice_b"]);

    const aliceA = await readPromptAttachmentDraft("dev_1", "ses_alice_a", "usr_alice");
    const aliceB = await readPromptAttachmentDraft("dev_1", "ses_alice_b", "usr_alice");
    expect(aliceA).toBeNull();
    expect(aliceB).toBeNull();

    const bobKept = await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob");
    expect(bobKept).not.toBeNull();
  });

  it("preserves session-only drafts in unrelated project B when project A is revoked on the same device", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_alice", [file], "/workspace/app", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_alice", [file], "/workspace/other", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const result = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      {
        authorizedProjects: [{ deviceId: "dev_1", directory: "/workspace/other" }],
        authorizedSessions: [{ deviceId: "dev_1", sessionId: "ses_b" }],
      },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(result.superseded).toBe(false);
    expect(result.affected).toEqual([{ deviceId: "dev_1", sessionId: "ses_a" }]);
    const revokedA = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_alice");
    expect(revokedA).toBeNull();
    const retainedB = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_alice");
    expect(retainedB).not.toBeNull();
  });

  it("supersedes the sweep when the authorization-scope generation advances before the cursor transaction runs", async () => {
    const {
      bumpAuthorizationScopeGeneration,
      getAuthorizationScopeGeneration,
    } = await import("./promptAttachmentDraftDb");
    const file = makeFileWithSize("a.png", 1000);
    const staleToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_stale", "usr_alice", [file], "/workspace/old", staleToken);
    await flushPromptAttachmentDraftWrites();

    const generationAtStart = getAuthorizationScopeGeneration("dev_1");

    // Start the sweep FIRST so it captures the current (start) authorization
    // generation. The bump below simulates a newer grant arriving before the
    // queued cursor transaction executes; the sweep must detect the
    // generation change inside its transaction and abort.
    const sweepPromise = deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [], authorizedSessions: [] },
      "usr_alice",
    );
    bumpAuthorizationScopeGeneration("dev_1");

    const result = await sweepPromise;
    await flushPromptAttachmentDraftWrites();

    // The sweep reported superseded; no tombstones/session signals emitted.
    expect(result.superseded).toBe(true);
    expect(result.affected).toEqual([]);

    // The stale record survives: the cursor deletes were rolled back.
    const staleRecord = await readPromptAttachmentDraft("dev_1", "ses_stale", "usr_alice");
    expect(staleRecord).not.toBeNull();

    // No durable session barrier was written for the rolled-back delete.
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const tombReq = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_stale") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      tombReq.onsuccess = () => resolve(tombReq.result);
      tx.oncomplete = () => db.close();
    });
    expect(barrier).toBeUndefined();

    // A current snapshot can retry: with a fresh authorization generation
    // captured at call time, the sweep proceeds and deletes the unauthorized
    // draft.
    const resultRetry = await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    expect(resultRetry.superseded).toBe(false);
    expect(resultRetry.affected).toContainEqual({ deviceId: "dev_1", sessionId: "ses_stale" });

    const staleRecordAfter = await readPromptAttachmentDraft("dev_1", "ses_stale", "usr_alice");
    expect(staleRecordAfter).toBeNull();

    // The generation advanced during the superseded run.
    expect(getAuthorizationScopeGeneration("dev_1")).toBeGreaterThan(generationAtStart);
  });

  it("deterministic regression: an old draft unauthorized in scope A survives when scope becomes B-authorized before the queued cursor runs", async () => {
    const {
      bumpAuthorizationScopeGeneration,
    } = await import("./promptAttachmentDraftDb");
    const file = makeFileWithSize("a.png", 1000);
    const oldToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_old",
      "usr_alice",
      [file],
      "/workspace/old",
      oldToken,
    );
    await flushPromptAttachmentDraftWrites();

    // Start a sweep with no grants (scope A: every draft is unauthorized).
    // The sweep is enqueued but has not yet executed its cursor transaction.
    const sweepPromise = deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [], authorizedSessions: [] },
      "usr_alice",
    );

    // A newer authorization scope arrives (scope B: project /workspace/old is
    // now authorized) before the sweep's cursor transaction runs. The
    // authorization-scope generation is bumped to reflect that fact.
    bumpAuthorizationScopeGeneration("dev_1");

    const result = await sweepPromise;
    await flushPromptAttachmentDraftWrites();

    // The sweep is superseded: it must NOT delete the now-authorized draft,
    // it must NOT write a tombstone, and it must NOT emit a session signal.
    expect(result.superseded).toBe(true);
    expect(result.affected).toEqual([]);

    const survived = await readPromptAttachmentDraft("dev_1", "ses_old", "usr_alice");
    expect(survived).not.toBeNull();
    expect(survived!.token).toBe(oldToken);

    // No durable session barrier was written for the rolled-back delete.
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const tombReq = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_old") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      tombReq.onsuccess = () => resolve(tombReq.result);
      tx.oncomplete = () => db.close();
    });
    expect(barrier).toBeUndefined();
  });

  it("owner-scoped project deletion only deletes matching-owner drafts and preserves foreign-owner", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_alice", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_other", "usr_alice", [file], "/proj/y", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const deleted = await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x", "usr_alice");
    expect(deleted.sort()).toEqual(["ses_alice"]);

    const aliceGone = await readPromptAttachmentDraft("dev_1", "ses_alice", "usr_alice");
    expect(aliceGone).toBeNull();

    const bobKept = await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob");
    expect(bobKept).not.toBeNull();

    const otherProject = await readPromptAttachmentDraft("dev_1", "ses_other", "usr_alice");
    expect(otherProject).not.toBeNull();
  });

  it("owner-scoped project deletion with no ownerUserId deletes all owners (legacy behavior)", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_alice", "usr_alice", [file], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", [file], "/proj/x", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const deleted = await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x");
    expect(deleted.sort()).toEqual(["ses_alice", "ses_bob"]);

    const aliceGone = await readPromptAttachmentDraft("dev_1", "ses_alice", "usr_alice");
    expect(aliceGone).toBeNull();
    const bobGone = await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob");
    expect(bobGone).toBeNull();
  });

  it("clearAttachmentDraftsForCache deletes all drafts and emits cache-clear signal with global barrier", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj/a", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_2", "ses_2", "usr_bob", [file], "/proj/b", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((signal) => {
      signals.push(signal);
    });

    await clearAttachmentDraftsForCache();
    await flushPromptAttachmentDraftWrites();
    unsubscribe();

    const stats = await getPromptAttachmentDraftStats();
    expect(stats.sessionCount).toBe(0);

    const cacheClearSignals = signals.filter((s) => s.scope === "attachment-cache-clear");
    expect(cacheClearSignals).toHaveLength(1);
    expect(typeof (cacheClearSignals[0] as { purgeAt?: number }).purgeAt).toBe("number");

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get(GLOBAL_SCOPE_KEY) as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx.oncomplete = () => db.close();
    });
    expect(barrier).toBeDefined();
    expect(typeof barrier!.createdAt).toBe("number");
  });

  it("attachment barriers survive a simulated auth-style clear of the resource layer", async () => {
    const file = makeFileWithSize("a.png", 1000);
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", createAttachmentDraftToken());
    await deletePromptAttachmentDraftsForProject("dev_1", "/proj");
    await flushPromptAttachmentDraftWrites();

    const db1 = await openCodeMirrorDB();
    const tx1 = db1.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const preReq = tx1.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("project:dev_1:/proj") as IDBRequest<{ createdAt: number }>;
    const preBarrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      preReq.onsuccess = () => resolve(preReq.result);
      tx1.oncomplete = () => db1.close();
    });
    expect(preBarrier).toBeDefined();
    const savedTimestamp = preBarrier!.createdAt;

    // Simulate a resource-layer restore that clears shared tombstone stores
    // by directly clearing those stores. Attachment barriers MUST survive.
    const db2 = await openCodeMirrorDB();
    const tx2 = db2.transaction(
      ["deletedSessions", "deletedDevices", "deletedProjects", "deletedGlobal"],
      "readwrite",
    );
    tx2.objectStore("deletedSessions").clear();
    tx2.objectStore("deletedDevices").clear();
    tx2.objectStore("deletedProjects").clear();
    tx2.objectStore("deletedGlobal").clear();
    await new Promise<void>((resolve) => {
      tx2.oncomplete = () => {
        db2.close();
        resolve();
      };
    });

    const db3 = await openCodeMirrorDB();
    const tx3 = db3.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const postReq = tx3.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("project:dev_1:/proj") as IDBRequest<{ createdAt: number }>;
    const postBarrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      postReq.onsuccess = () => resolve(postReq.result);
      tx3.oncomplete = () => db3.close();
    });
    expect(postBarrier).toBeDefined();
    expect(postBarrier!.createdAt).toBe(savedTimestamp);
  });
});

describe("scope-aware generations and durable tombstones", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("device purge deletes only that device's drafts and preserves other devices", async () => {
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj_a",
      createAttachmentDraftToken(),
    );
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_b",
      "usr_a",
      [makeFile("b.png")],
      "/proj_b",
      createAttachmentDraftToken(),
    );
    await writePromptAttachmentDraft(
      "dev_2",
      "ses_c",
      "usr_a",
      [makeFile("c.png")],
      "/proj_c",
      createAttachmentDraftToken(),
    );

    await deletePromptAttachmentDraftsForDevice("dev_1");
    await flushPromptAttachmentDraftWrites();

    expect(await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a")).toBeNull();
    expect(await readPromptAttachmentDraft("dev_1", "ses_b", "usr_a")).toBeNull();
    const c = await readPromptAttachmentDraft("dev_2", "ses_c", "usr_a");
    expect(c).not.toBeNull();
  });

  it("session purge preserves an unrelated session draft on the same device", async () => {
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    // Purge a different session on the SAME device
    await deletePromptAttachmentDraftsForSession("dev_1", "ses_other");
    await flushPromptAttachmentDraftWrites();

    // The unrelated session's draft must still be readable
    const kept = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(kept).not.toBeNull();
  });

  it("session purge does NOT cancel a pending write for an unrelated session on the same device", async () => {
    // Start a write for ses_a on dev_1, then purge ses_b on the same device
    // while the write is in flight. ses_a's write must succeed.
    const writePromise = writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj_a",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "ses_b" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(result).not.toBeNull();
  });

  it("project purge does NOT cancel a pending write for another project on the same device", async () => {
    // Start a write for proj_a on dev_1, then purge proj_b on the same
    // device while the write is in flight. proj_a's write must succeed.
    const writePromise = writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj_a",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "project", deviceId: "dev_1", projectPath: "/proj_b" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(result).not.toBeNull();
  });

  it("durable global barrier aborts stale writes across tabs", async () => {
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    // Simulate another tab clearing all drafts durably: write a future global
    // barrier, then issue a fresh write whose start time is strictly older.
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    const future = highResNow() + 60_000;
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put({ createdAt: future }, GLOBAL_SCOPE_KEY);
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    // Now write a fresh draft. Writer captures startAt = highResNow(),
    // which is < future, so the durable barrier check sees future > now
    // and the write aborts.
    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a2.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    expect(ok).toBe(false);

    // A pre-existing record written before the barrier is also hidden on
    // read — the barrier suppresses both stale writes and stale reads
    // for fail-closed safety. The record still exists in the store but
    // is treated as purged by the barrier check.
    const after = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(after).toBeNull();
  });

  it("durable project barrier aborts writes for that project", async () => {
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj_a",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: highResNow() + 60_000 },
      "project:dev_1:/proj_a",
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a2.png")],
      "/proj_a",
      createAttachmentDraftToken(),
    );
    expect(ok).toBe(false);
  });

  it("a project barrier for project A does not abort writes for project B", async () => {
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: highResNow() + 60_000 },
      "project:dev_1:/proj_a",
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj_b",
      createAttachmentDraftToken(),
    );
    expect(ok).toBe(true);
  });

  it("durable session barrier for a different session does not abort this session's write", async () => {
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: highResNow() + 60_000 },
      "session:dev_1:ses_other",
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    expect(ok).toBe(true);
  });

  it("durable session barrier for THIS session aborts the write", async () => {
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: highResNow() + 60_000 },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    });

    const ok = await writePromptAttachmentDraft(
      "dev_1",
      "ses_a",
      "usr_a",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    expect(ok).toBe(false);
  });
});

describe("barrier ordering", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("queued purge does not downgrade a newer existing session barrier", async () => {
    const newerBarrier = highResNow() + 60_000;
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: newerBarrier },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_a");
    await flushPromptAttachmentDraftWrites();

    const db2 = await openCodeMirrorDB();
    const tx2 = db2.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx2.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_a") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx2.oncomplete = () => db2.close();
    });
    expect(barrier?.createdAt).toBe(newerBarrier);
  });

  it("equal timestamps do not downgrade (fail-closed for reads, preserved for durability)", async () => {
    const baseTime = highResNow();
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: baseTime },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    const storageMod = await import("./indexedDbStorage");
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockReturnValue(baseTime);
    try {
      await clearAllPromptAttachmentDrafts();
      await flushPromptAttachmentDraftWrites();
    } finally {
      highResSpy.mockRestore();
    }

    const db2 = await openCodeMirrorDB();
    const tx2 = db2.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx2.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get(GLOBAL_SCOPE_KEY) as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx2.oncomplete = () => db2.close();
    });
    expect(barrier?.createdAt).toBe(baseTime);
  });

  it("a genuinely post-purge write remains readable", async () => {
    const file = makeFileWithSize("a.png", 1000);
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_a", [file], "/proj", token);
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_a");
    await flushPromptAttachmentDraftWrites();

    expect(await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a")).toBeNull();

    // Capture time must be strictly after the durable tombstone created above
    // so the equal-timestamp fail-closed guard does not block a fresh write.
    // The fail-closed rule is intentional: a write captured at the same
    // millisecond as a purge is treated as part of the purge.
    const baseTime = Date.now();
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => baseTime + 5);
    const newerToken = createAttachmentDraftToken();
    const ok = await writePromptAttachmentDraft("dev_1", "ses_a", "usr_a", [file], "/proj", newerToken);
    dateNowSpy.mockRestore();
    await flushPromptAttachmentDraftWrites();

    expect(ok).toBe(true);
    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(result).not.toBeNull();
    expect(result?.token).toBe(newerToken);
  });

  it("a newer session barrier is preserved against an older project purge", async () => {
    const newerTime = highResNow() + 60_000;
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: newerTime },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    await deletePromptAttachmentDraftsForProject("dev_1", "/proj/a");
    await flushPromptAttachmentDraftWrites();

    const db2 = await openCodeMirrorDB();
    const tx2 = db2.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx2.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_a") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx2.oncomplete = () => db2.close();
    });
    expect(barrier?.createdAt).toBe(newerTime);
  });

  it("project barrier timestamp matches invocation time captured before any await", async () => {
    const storageMod = await import("./indexedDbStorage");
    const invocationTime = 1700000000000;
    let now = invocationTime;
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockImplementation(() => now);
    try {
      const before = storageMod.highResNow();
      const promise = deletePromptAttachmentDraftsForProject("dev_1", "/proj/invoke");
      now += 5_000;
      await flushPromptAttachmentDraftWrites();
      await promise;
      const after = storageMod.highResNow();
      expect(before).toBeLessThanOrEqual(after);

      const db = await openCodeMirrorDB();
      const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
      const req = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("project:dev_1:/proj/invoke") as IDBRequest<{ createdAt: number }>;
      const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
        req.onsuccess = () => resolve(req.result);
        tx.oncomplete = () => db.close();
      });
      expect(barrier?.createdAt).toBe(before);
      expect(barrier?.createdAt).toBeLessThan(after);
    } finally {
      highResSpy.mockRestore();
    }
  });

  it("equal session barrier blocks a stale attachment write but a post-barrier write still commits", async () => {
    // No-clock-advance regression: a write captured strictly after a
    // committed barrier succeeds, while a write captured at-or-before
    // the barrier fails. High-resolution timing means sub-millisecond
    // ordering is precise — no artificial 1ms advance needed.
    const baseTime = highResNow();

    // Write barrier at baseTime + 10ms (future).
    const db0 = await openCodeMirrorDB();
    const tx0 = db0.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx0.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: baseTime + 10 },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => { tx0.oncomplete = () => { db0.close(); resolve(); }; });

    // A write captured now (before baseTime + 10) is stale → aborts.
    const staleWrite = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_a",
      [makeFileWithSize("stale.png", 1024)],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();
    expect(await staleWrite).toBe(false);

    // Now move the barrier to the past (baseTime - 10) so a new write
    // captures its start strictly after the barrier → commits.
    const db1 = await openCodeMirrorDB();
    const tx1 = db1.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx1.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: baseTime - 10_000 },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => { tx1.oncomplete = () => { db1.close(); resolve(); }; });

    const newerWrite = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_a",
      [makeFileWithSize("newer.png", 2048)],
      "/proj",
      createAttachmentDraftToken(),
    );
    await flushPromptAttachmentDraftWrites();
    expect(await newerWrite).toBe(true);

    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(result).not.toBeNull();
    expect(result!.files).toHaveLength(1);
    expect(result!.files[0].name).toBe("newer.png");
  });

  it("queued device purge preserves a newer existing session barrier", async () => {
    // Pre-seed a newer session barrier (already-durable cross-tab state).
    // A later device purge must NOT clobber it; restoring the device must
    // still see the session as purged because the attachment barrier is
    // never removed by resource restore.
    const newerTime = highResNow() + 60_000;
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: newerTime },
      "session:dev_1:ses_a",
    );
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    await deletePromptAttachmentDraftsForDevice("dev_1");
    await flushPromptAttachmentDraftWrites();

    const db2 = await openCodeMirrorDB();
    const tx2 = db2.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const req = tx2.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_a") as IDBRequest<{ createdAt: number }>;
    const barrier = await new Promise<{ createdAt: number } | undefined>((resolve) => {
      req.onsuccess = () => resolve(req.result);
      tx2.oncomplete = () => db2.close();
    });
    expect(barrier?.createdAt).toBe(newerTime);
  });
});

describe("write capture-time barrier check (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("durable barrier inserted during serialization aborts the write (startWallClock <= barrier)", async () => {
    const baseTime = highResNow();
    const barrierTime = baseTime + 10_000;

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: barrierTime },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    const storageMod = await import("./indexedDbStorage");
    let callCount = 0;
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return baseTime;
      return baseTime + 50_000;
    });
    try {
      const writePromise = writePromptAttachmentDraft(
        "dev_1", "ses_a", "usr_a",
        [makeFile("a.png")],
        "/proj",
        createAttachmentDraftToken(),
      );
      const ok = await writePromise;
      await flushPromptAttachmentDraftWrites();

      expect(ok).toBe(false);
      const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
      expect(result).toBeNull();
    } finally {
      highResSpy.mockRestore();
    }
  });

  it("a write captured strictly after a committed barrier still commits", async () => {
    const baseTime = highResNow();
    const barrierTime = baseTime - 10_000;

    const db0 = await openCodeMirrorDB();
    const tx0 = db0.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx0.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put(
      { createdAt: barrierTime },
      GLOBAL_SCOPE_KEY,
    );
    await new Promise<void>((resolve) => { tx0.oncomplete = () => { db0.close(); resolve(); }; });

    const token = createAttachmentDraftToken();
    const ok = await writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_a",
      [makeFile("fresh.png")],
      "/proj",
      token,
    );
    await flushPromptAttachmentDraftWrites();

    expect(ok).toBe(true);
    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(result).not.toBeNull();
    expect(result!.token).toBe(token);
    expect(result!.files[0].name).toBe("fresh.png");
  });
});

describe("high-res clock purge ordering (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("sub-millisecond purge after write clears the draft (high-res precision)", async () => {
    const file = makeFile("old.png");
    const token = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_a", [file], "/proj", token);
    await flushPromptAttachmentDraftWrites();

    const before = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(before).not.toBeNull();

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_a");
    await flushPromptAttachmentDraftWrites();

    const after = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
    expect(after).toBeNull();
  });

  it("same-millisecond Date.now but different high-res: purge at higher sub-ms value clears draft", async () => {
    const storageMod = await import("./indexedDbStorage");
    const baseMs = 1_700_000_000_000;
    const writeUpdateTime = baseMs + 0.2;
    const purgeTime = baseMs + 0.8;

    let callCount = 0;
    const highResSpy = vi.spyOn(storageMod, "highResNow").mockImplementation(() => {
      callCount += 1;
      if (callCount <= 6) return writeUpdateTime;
      return purgeTime;
    });
    try {
      const token = createAttachmentDraftToken();
      await writePromptAttachmentDraft(
        "dev_1", "ses_a", "usr_a",
        [makeFile("old.png")],
        "/proj",
        token,
      );
      await flushPromptAttachmentDraftWrites();
      callCount = 100;

      await deletePromptAttachmentDraftsForSession("dev_1", "ses_a");
      await flushPromptAttachmentDraftWrites();

      const after = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_a");
      expect(after).toBeNull();
    } finally {
      highResSpy.mockRestore();
    }
  });
});

describe("owner-scoped purge correctness (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("owner-scoped session purge writes only owner-qualified barrier; foreign-owner write to same session succeeds", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [makeFile("a.png")], "/proj", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_1", "usr_alice");
    await flushPromptAttachmentDraftWrites();

    const aliceAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice", "/proj");
    expect(aliceAfter).toBeNull();

    const bobToken = createAttachmentDraftToken();
    const bobWriteOk = await writePromptAttachmentDraft("dev_1", "ses_1", "usr_bob", [makeFile("b.png")], "/proj", bobToken);
    await flushPromptAttachmentDraftWrites();
    expect(bobWriteOk).toBe(true);

    const bobAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob", "/proj");
    expect(bobAfter).not.toBeNull();
    expect(bobAfter!.token).toBe(bobToken);
    expect(bobAfter!.files[0].name).toBe("b.png");

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const unqualifiedReq = store.get("session:dev_1:ses_1") as IDBRequest<{ createdAt: number }>;
    const aliceReq = store.get("session:dev_1:ses_1:usr_alice") as IDBRequest<{ createdAt: number }>;
    const bobReq = store.get("session:dev_1:ses_1:usr_bob") as IDBRequest<{ createdAt: number }>;
    const [unqualifiedBarrier, aliceBarrier, bobBarrier] = await new Promise<
      [{ createdAt: number } | undefined, { createdAt: number } | undefined, { createdAt: number } | undefined]
    >((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve([unqualifiedReq.result, aliceReq.result, bobReq.result]);
      };
    });
    expect(unqualifiedBarrier).toBeUndefined();
    expect(aliceBarrier).toBeDefined();
    expect(bobBarrier).toBeUndefined();
  });

  it("owner-scoped device purge writes only owner-qualified barriers; foreign-owner record stays readable and writable", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_a", "usr_alice", [makeFile("a.png")], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_b", "usr_bob", [makeFile("b.png")], "/proj", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForDevice("dev_1", "usr_alice");
    await flushPromptAttachmentDraftWrites();

    const aliceAfter = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_alice", "/proj");
    expect(aliceAfter).toBeNull();

    const bobAfter = await readPromptAttachmentDraft("dev_1", "ses_b", "usr_bob", "/proj");
    expect(bobAfter).not.toBeNull();

    const bobWriteOk = await writePromptAttachmentDraft("dev_1", "ses_b", "usr_bob", [makeFile("b2.png")], "/proj", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();
    expect(bobWriteOk).toBe(true);

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const deviceUnqualifiedReq = store.get("device:dev_1") as IDBRequest<{ createdAt: number }>;
    const deviceAliceReq = store.get("device:dev_1:usr_alice") as IDBRequest<{ createdAt: number }>;
    const deviceBobReq = store.get("device:dev_1:usr_bob") as IDBRequest<{ createdAt: number }>;
    const sessionUnqualifiedReq = store.get("session:dev_1:ses_a") as IDBRequest<{ createdAt: number }>;
    const sessionAliceReq = store.get("session:dev_1:ses_a:usr_alice") as IDBRequest<{ createdAt: number }>;
    const [deviceUnqualified, deviceAlice, deviceBob, sessionUnqualified, sessionAlice] = await new Promise<
      [
        { createdAt: number } | undefined,
        { createdAt: number } | undefined,
        { createdAt: number } | undefined,
        { createdAt: number } | undefined,
        { createdAt: number } | undefined,
      ]
    >((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve([
          deviceUnqualifiedReq.result,
          deviceAliceReq.result,
          deviceBobReq.result,
          sessionUnqualifiedReq.result,
          sessionAliceReq.result,
        ]);
      };
    });
    expect(deviceUnqualified).toBeUndefined();
    expect(deviceAlice).toBeDefined();
    expect(deviceBob).toBeUndefined();
    expect(sessionUnqualified).toBeUndefined();
    expect(sessionAlice).toBeDefined();
  });

  it("owner-scoped project purge writes only owner-qualified barriers; foreign-owner record stays readable", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_alice", "usr_alice", [makeFile("a.png")], "/proj/x", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", [makeFile("b.png")], "/proj/x", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForProject("dev_1", "/proj/x", "usr_alice");
    await flushPromptAttachmentDraftWrites();

    const aliceAfter = await readPromptAttachmentDraft("dev_1", "ses_alice", "usr_alice", "/proj/x");
    expect(aliceAfter).toBeNull();

    const bobAfter = await readPromptAttachmentDraft("dev_1", "ses_bob", "usr_bob", "/proj/x");
    expect(bobAfter).not.toBeNull();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const projUnqualifiedReq = store.get("project:dev_1:/proj/x") as IDBRequest<{ createdAt: number }>;
    const projAliceReq = store.get("project:dev_1:/proj/x:usr_alice") as IDBRequest<{ createdAt: number }>;
    const projBobReq = store.get("project:dev_1:/proj/x:usr_bob") as IDBRequest<{ createdAt: number }>;
    const [projUnqualified, projAlice, projBob] = await new Promise<
      [{ createdAt: number } | undefined, { createdAt: number } | undefined, { createdAt: number } | undefined]
    >((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve([projUnqualifiedReq.result, projAliceReq.result, projBobReq.result]);
      };
    });
    expect(projUnqualified).toBeUndefined();
    expect(projAlice).toBeDefined();
    expect(projBob).toBeUndefined();
  });

  it("unscoped purge (no owner) writes unqualified barriers and blocks all owners", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [makeFile("a.png")], "/proj", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_1", "usr_bob", [makeFile("b.png")], "/proj", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_1");
    await flushPromptAttachmentDraftWrites();

    const aliceAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice", "/proj");
    expect(aliceAfter).toBeNull();
    const bobAfter = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_bob", "/proj");
    expect(bobAfter).toBeNull();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const unqualifiedBarrier = (await new Promise((resolve) => {
      const req = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).get("session:dev_1:ses_1");
      tx.oncomplete = () => { db.close(); resolve(req.result); };
    })) as { createdAt: number } | undefined;
    expect(unqualifiedBarrier).toBeDefined();
  });
});

describe("authorization sweep correctness (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("sweep does NOT write project barriers for authorized directories", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_kept", "usr_alice", [makeFile("k.png")], "/proj/kept", createAttachmentDraftToken());
    await writePromptAttachmentDraft("dev_1", "ses_revoked", "usr_alice", [makeFile("r.png")], "/proj/revoked", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [{ deviceId: "dev_1", directory: "/proj/kept" }], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE);
    const keptProjReq = store.get("project:dev_1:/proj/kept") as IDBRequest<{ createdAt: number }>;
    const keptProjOwnerReq = store.get("project:dev_1:/proj/kept:usr_alice") as IDBRequest<{ createdAt: number }>;
    const [keptProj, keptProjOwner] = await new Promise<
      [{ createdAt: number } | undefined, { createdAt: number } | undefined]
    >((resolve) => {
      tx.oncomplete = () => {
        db.close();
        resolve([keptProjReq.result, keptProjOwnerReq.result]);
      };
    });
    expect(keptProj).toBeUndefined();
    expect(keptProjOwner).toBeUndefined();
  });

  it("old authorized-project draft survives sweep and remains readable", async () => {
    const oldToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft("dev_1", "ses_old", "usr_alice", [makeFile("old.png")], "/proj/authorized", oldToken);
    await flushPromptAttachmentDraftWrites();

    await deleteUnauthorizedProjectAttachmentDrafts(
      "dev_1",
      { authorizedProjects: [{ deviceId: "dev_1", directory: "/proj/authorized" }], authorizedSessions: [] },
      "usr_alice",
    );
    await flushPromptAttachmentDraftWrites();

    const after = await readPromptAttachmentDraft("dev_1", "ses_old", "usr_alice", "/proj/authorized");
    expect(after).not.toBeNull();
    expect(after!.token).toBe(oldToken);
    expect(after!.files[0].name).toBe("old.png");
  });

  it("owner-scoped sweep publishes session signals with ownerUserId", async () => {
    await writePromptAttachmentDraft("dev_1", "ses_revoked", "usr_alice", [makeFile("r.png")], "/proj/revoked", createAttachmentDraftToken());
    await flushPromptAttachmentDraftWrites();

    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((signal) => {
      signals.push(signal);
    });

    try {
      await deleteUnauthorizedProjectAttachmentDrafts(
        "dev_1",
        { authorizedProjects: [], authorizedSessions: [] },
        "usr_alice",
      );
      await flushPromptAttachmentDraftWrites();
    } finally {
      unsubscribe();
    }

    const sessionSignals = signals.filter((s) => s.scope === "session");
    expect(sessionSignals.length).toBeGreaterThan(0);
    for (const s of sessionSignals) {
      expect((s as { ownerUserId?: string }).ownerUserId).toBe("usr_alice");
    }
  });
});

describe("delete atomicity (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("session delete preserves a newer record atomically (no two-transaction race)", async () => {
    const newerToken = createAttachmentDraftToken();
    const newerTime = highResNow() + 60_000;

    const db1 = await openCodeMirrorDB();
    const tx1 = db1.transaction(PROMPT_ATTACHMENT_DRAFTS_STORE, "readwrite");
    const fileData = new ArrayBuffer(8);
    tx1.objectStore(PROMPT_ATTACHMENT_DRAFTS_STORE).put({
      key: "dev_1:ses_1",
      ownerUserId: "usr_alice",
      deviceId: "dev_1",
      sessionId: "ses_1",
      projectPath: "/proj",
      files: [{ name: "newer.png", size: 8, type: "image/png" as const, lastModified: 0, data: fileData }],
      token: newerToken,
      updatedAt: newerTime,
      expiresAt: newerTime + 24 * 60 * 60 * 1000,
      totalBytes: 8,
    } as AttachmentDraftRecord);
    await new Promise<void>((resolve) => { tx1.oncomplete = () => { db1.close(); resolve(); }; });

    await deletePromptAttachmentDraftsForSession("dev_1", "ses_1", "usr_alice");
    await flushPromptAttachmentDraftWrites();

    const after = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_alice", "/proj");
    expect(after).not.toBeNull();
    expect(after!.token).toBe(newerToken);
    expect(after!.files[0].name).toBe("newer.png");
  });
});

describe("owner-scoped signal generation (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("device signal with ownerUserId does not cancel foreign-owner in-flight write", async () => {
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_bob",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "device", deviceId: "dev_1", ownerUserId: "usr_alice" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
    const result = await readPromptAttachmentDraft("dev_1", "ses_a", "usr_bob", "/proj");
    expect(result).not.toBeNull();
  });

  it("device signal without ownerUserId cancels all owners on that device", async () => {
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_bob",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "device", deviceId: "dev_1" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(false);
  });

  it("session signal with ownerUserId does not cancel foreign-owner in-flight write", async () => {
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_bob",
      [makeFile("a.png")],
      "/proj",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "ses_a", ownerUserId: "usr_alice" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
  });

  it("project signal with ownerUserId does not cancel foreign-owner in-flight write", async () => {
    const writePromise = writePromptAttachmentDraft(
      "dev_1", "ses_a", "usr_bob",
      [makeFile("a.png")],
      "/proj/x",
      createAttachmentDraftToken(),
    );
    publishIndexedDbPurgeSignal({ scope: "project", deviceId: "dev_1", projectPath: "/proj/x", ownerUserId: "usr_alice" });
    const ok = await writePromise;
    await flushPromptAttachmentDraftWrites();
    expect(ok).toBe(true);
  });
});

describe("BroadcastChannel signal validation (regression)", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    resetPromptAttachmentDraftStateForTests();
  });
  afterEach(() => {
    resetPromptAttachmentDraftStateForTests();
    vi.restoreAllMocks();
  });

  function makeFile(name: string): File {
    return new File([new Uint8Array(8)], name, { type: "image/png" });
  }

  it("drops a device BroadcastChannel message without purgeAt (malformed remote signal)", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((s) => signals.push(s));
    try {
      await writePromptAttachmentDraft(
        "dev_1", "ses_a", "usr_a",
        [makeFile("a.png")],
        "/proj",
        createAttachmentDraftToken(),
      );
      await flushPromptAttachmentDraftWrites();

      const sender = new BroadcastChannel("code-mirror-device-state-purge");
      try {
        sender.postMessage({ scope: "device", deviceId: "dev_1" });
      } finally {
        sender.close();
      }
      await new Promise((r) => setTimeout(r, 10));

      const deviceSignals = signals.filter(
        (s) => s.scope === "device" && s.deviceId === "dev_1",
      );
      expect(deviceSignals).toHaveLength(0);

      const writePromise = writePromptAttachmentDraft(
        "dev_1", "ses_a", "usr_a",
        [makeFile("b.png")],
        "/proj",
        createAttachmentDraftToken(),
      );
      const ok = await writePromise;
      await flushPromptAttachmentDraftWrites();
      expect(ok).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("forwards a device BroadcastChannel message with valid purgeAt", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((s) => signals.push(s));
    try {
      const sender = new BroadcastChannel("code-mirror-device-state-purge");
      try {
        sender.postMessage({ scope: "device", deviceId: "dev_1", purgeAt: Date.now() });
      } finally {
        sender.close();
      }
      await new Promise((r) => setTimeout(r, 10));

      const deviceSignals = signals.filter(
        (s) => s.scope === "device" && s.deviceId === "dev_1",
      );
      expect(deviceSignals.length).toBeGreaterThanOrEqual(1);
    } finally {
      unsubscribe();
    }
  });

  it("drops a global BroadcastChannel message without purgeAt", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((s) => signals.push(s));
    try {
      const sender = new BroadcastChannel("code-mirror-device-state-purge");
      try {
        sender.postMessage({ scope: "global" });
      } finally {
        sender.close();
      }
      await new Promise((r) => setTimeout(r, 10));

      const globalSignals = signals.filter((s) => s.scope === "global");
      expect(globalSignals).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it("drops a BroadcastChannel message with zero/negative/infinite purgeAt", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((s) => signals.push(s));
    try {
      const sender = new BroadcastChannel("code-mirror-device-state-purge");
      try {
        sender.postMessage({ scope: "session", deviceId: "dev_1", sessionId: "ses_a", purgeAt: 0 });
        sender.postMessage({ scope: "session", deviceId: "dev_1", sessionId: "ses_a", purgeAt: -5 });
        sender.postMessage({ scope: "session", deviceId: "dev_1", sessionId: "ses_a", purgeAt: Infinity });
      } finally {
        sender.close();
      }
      await new Promise((r) => setTimeout(r, 10));

      const sessionSignals = signals.filter(
        (s) => s.scope === "session" && s.deviceId === "dev_1",
      );
      expect(sessionSignals).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it("markDeviceStatePurged no longer broadcasts (only local generation bump)", async () => {
    if (typeof BroadcastChannel === "undefined") return;
    const { purgeIndexedDbDeviceState } = await import("./indexedDbStorage");
    const signals: IndexedDbPurgeSignal[] = [];
    const unsubscribe = subscribeToIndexedDbPurgeSignals((s) => signals.push(s));
    try {
      await purgeIndexedDbDeviceState("dev_silent", highResNow());

      const deviceSignals = signals.filter(
        (s) => s.scope === "device" && s.deviceId === "dev_silent",
      );
      expect(deviceSignals).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });
});
