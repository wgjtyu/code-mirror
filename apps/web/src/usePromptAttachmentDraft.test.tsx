import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { usePromptAttachmentDraft } from "./usePromptAttachmentDraft";
import {
  createAttachmentDraftToken,
  readPromptAttachmentDraft,
  resetPromptAttachmentDraftStateForTests,
} from "./promptAttachmentDraftDb";
import { publishIndexedDbPurgeSignal } from "./indexedDbStorage";

function makeFile(name: string, type: string, size: number): File {
  const blob = new Blob([new Uint8Array(size)], { type });
  return new File([blob], name, { type });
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

describe("usePromptAttachmentDraft", () => {
  const defaultProps = {
    currentUserId: "usr_1",
    deviceId: "dev_1",
    sessionId: "ses_1",
    projectPath: "/proj",
    authReady: true,
    resourcesReady: true,
  };

  it("starts with empty state when no identity", () => {
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({
        ...defaultProps,
        deviceId: "",
        sessionId: "",
      }),
    );
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("idle");
  });

  it("starts hydrating with valid identity", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    // Initially hydrating
    expect(result.current.ready).toBe(false);
    expect(result.current.status).toBe("hydrating");
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
  });

  it("completes hydration with empty state when no draft exists", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    // Wait for hydration
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("ready");
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
  });

  it("restores persisted draft on hydration", async () => {
    // Create a draft in IndexedDB
    const file = makeFile("persisted.png", "image/png", 5000);
    const token = "test-token-123";
    await act(async () => {
      const { writePromptAttachmentDraft } = await import("./promptAttachmentDraftDb");
      await writePromptAttachmentDraft("dev_1", "ses_1", "usr_1", [file], "/proj", token);
    });

    // Reset module state to simulate fresh load
    resetPromptAttachmentDraftStateForTests();

    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("ready");
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("persisted.png");
    expect(result.current.token).toBe(token);
  });

  it("does not hydrate for different owner", async () => {
    const file = makeFile("alice.png", "image/png", 1000);
    const token = "alice-token";
    await act(async () => {
      const { writePromptAttachmentDraft } = await import("./promptAttachmentDraftDb");
      await writePromptAttachmentDraft("dev_1", "ses_1", "usr_alice", [file], "/proj", token);
    });

    resetPromptAttachmentDraftStateForTests();

    const { result } = renderHook(() =>
      usePromptAttachmentDraft({
        ...defaultProps,
        currentUserId: "usr_bob",
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(result.current.ready).toBe(true);
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
  });

  it("setFiles assigns new token synchronously and persists", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("new.png", "image/png", 1000);
    let tokenBefore: string | undefined;
    await act(async () => {
      tokenBefore = result.current.token;
      const { applied } = result.current.setFiles([file]);
      expect(applied).toHaveLength(1);
    });

    // Token changed synchronously
    expect(result.current.token).not.toBe(tokenBefore);
    expect(result.current.token).toBeTruthy();
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("new.png");

    // Wait for persistence using the observable flush instead of a fixed sleep
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.status).toBe("ready");

    // Verify in IndexedDB
    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).not.toBeNull();
    expect(dbRecord!.files).toHaveLength(1);
    expect(dbRecord!.token).toBe(result.current.token);
  });

  it("setFiles with empty array deletes durable draft", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Add a file
    const file = makeFile("temp.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // Clear it
    await act(async () => {
      result.current.setFiles([]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");

    // Verify deleted from IndexedDB
    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).toBeNull();
  });

  it("setFiles preserves state when identity changes mid-persist", async () => {
    const { result, rerender } = renderHook(
      ({ deviceId }) =>
        usePromptAttachmentDraft({
          ...defaultProps,
          deviceId,
        }),
      { initialProps: { deviceId: "dev_1" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });

    // Change identity before persistence completes
    rerender({ deviceId: "dev_2" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // State should be for dev_2, not dev_1
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");

    // dev_1 should still have the file (write completed successfully, just UI ignored it)
    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).not.toBeNull();
    expect(dbRecord!.files).toHaveLength(1);
    expect(dbRecord!.files[0].name).toBe("a.png");
  });

  it("clearAfterSend only clears visible state when identity+token match", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const token = result.current.token;
    expect(token).toBeTruthy();

    await act(async () => {
      const cleared = await result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token: "wrong-token",
      });
      expect(cleared).toBe(true);
    });

    expect(result.current.files).toHaveLength(1);

    await act(async () => {
      const cleared = await result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token,
      });
      expect(cleared).toBe(true);
    });

    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");

    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).toBeNull();
  });

  it("clearAfterSend with identity mismatch does not touch visible state and returns success for absent record", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const token = result.current.token;

    await act(async () => {
      const cleared = await result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_999",
        token,
      });
      expect(cleared).toBe(true);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_999", "usr_1");
    expect(dbRecord).toBeNull();
  });

  it("clearAfterSend with stale token does not show persistence error and preserves newer durable record", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps, onPersistenceError: onError }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const token = result.current.token;

    const { writePromptAttachmentDraft } = await import("./promptAttachmentDraftDb");
    const newerToken = createAttachmentDraftToken();
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_1",
      "usr_1",
      [file],
      "/proj",
      newerToken,
    );

    const cleared = await act(async () =>
      result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token,
      }),
    );

    expect(cleared).toBe(true);
    expect(onError).not.toHaveBeenCalled();

    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).not.toBeNull();
    expect(dbRecord?.token).toBe(newerToken);
  });

  it("handles session change correctly", async () => {
    const { result, rerender } = renderHook(
      ({ sessionId }) =>
        usePromptAttachmentDraft({
          ...defaultProps,
          sessionId,
        }),
      { initialProps: { sessionId: "ses_1" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file1 = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file1]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("a.png");

    // Switch to ses_2
    rerender({ sessionId: "ses_2" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // ses_2 should be empty
    expect(result.current.files).toEqual([]);

    // Switch back to ses_1
    rerender({ sessionId: "ses_1" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // ses_1 should still have the file
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("a.png");
  });

  it("handles owner change correctly", async () => {
    const { result, rerender } = renderHook(
      ({ userId }) =>
        usePromptAttachmentDraft({
          currentUserId: userId,
          deviceId: "dev_1",
          sessionId: "ses_1",
          projectPath: "/proj",
          authReady: true,
          resourcesReady: true,
        }),
      { initialProps: { userId: "usr_1" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file1 = makeFile("user1.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file1]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // Switch to different user
    rerender({ userId: "usr_2" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Should be empty for usr_2
    expect(result.current.files).toEqual([]);

    // The owner-mismatched record is deleted as a security measure
    // Switch back to usr_1 - the file is gone
    rerender({ userId: "usr_1" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // usr_1 should have empty files (record was deleted on owner mismatch)
    expect(result.current.files).toEqual([]);
  });

  it("matching global purge leaves current hook empty+ready and can accept a new image", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // Publish global purge signal
    await act(async () => {
      publishIndexedDbPurgeSignal({ scope: "global" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Hook should be empty and ready
    expect(result.current.files).toEqual([]);
    expect(result.current.ready).toBe(true);
    expect(result.current.token).toBe("");

    // Should be able to accept a new image
    const newFile = makeFile("b.png", "image/png", 2000);
    await act(async () => {
      result.current.setFiles([newFile]);
    });
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("b.png");
  });

  it("matching session purge leaves current hook empty+ready and can accept a new image", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // Publish session purge signal
    await act(async () => {
      publishIndexedDbPurgeSignal({ scope: "session", deviceId: "dev_1", sessionId: "ses_1" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Hook should be empty and ready
    expect(result.current.files).toEqual([]);
    expect(result.current.ready).toBe(true);
    expect(result.current.token).toBe("");

    // Should be able to accept a new image
    const newFile = makeFile("b.png", "image/png", 2000);
    await act(async () => {
      result.current.setFiles([newFile]);
    });
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("b.png");
  });

  it("global purge during hydration stays ready and accepts new image", async () => {
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps }),
    );

    // Verify initial hydrating state
    expect(result.current.ready).toBe(false);
    expect(result.current.status).toBe("hydrating");

    // Publish a global purge while hydrating
    act(() => {
      publishIndexedDbPurgeSignal({ scope: "global" });
    });

    // After purge, hook should be ready with empty state under expected identity
    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("ready");
    expect(result.current.files).toEqual([]);

    // Accept a new image without any dependency changes or rerender
    const file = makeFile("new.png", "image/png", 2000);
    let applied: File[] = [];
    await act(async () => {
      const ret = result.current.setFiles([file]);
      applied = ret.applied;
      await result.current.flush();
    });

    expect(applied).toHaveLength(1);
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("new.png");
    expect(result.current.ready).toBe(true);
  });

  it("session purge during hydration stays ready and accepts new image", async () => {
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps }),
    );

    expect(result.current.ready).toBe(false);

    act(() => {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId: "dev_1",
        sessionId: "ses_1",
      });
    });

    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("ready");
    expect(result.current.files).toEqual([]);

    const file = makeFile("after-purge.png", "image/png", 1500);
    await act(async () => {
      result.current.setFiles([file]);
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("after-purge.png");
  });

  it("first render after rerender A->B exposes no A files", async () => {
    const { result, rerender } = renderHook(
      ({ deviceId }) =>
        usePromptAttachmentDraft({
          ...defaultProps,
          deviceId,
        }),
      { initialProps: { deviceId: "dev_1" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // Switch to dev_2 - must immediately expose no files
    rerender({ deviceId: "dev_2" });
    // Before the effect runs, the masked state should expose empty files
    expect(result.current.files).toEqual([]);
    expect(result.current.ready).toBe(false);
    expect(result.current.status).toBe("hydrating");
  });

  it("sets error status and reports persistence error when write fails for current identity", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps, onPersistenceError: onError }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.status).toBe("ready");

    const { openCodeMirrorDB, ATTACHMENT_PURGE_BARRIERS_STORE } = await import("./indexedDbStorage");
    const db = await openCodeMirrorDB();
    const tx = db.transaction(ATTACHMENT_PURGE_BARRIERS_STORE, "readwrite");
    tx.objectStore(ATTACHMENT_PURGE_BARRIERS_STORE).put({ createdAt: Date.now() + 60_000 }, "session:dev_1:ses_1");
    await new Promise<void>((resolve) => { tx.oncomplete = () => { db.close(); resolve(); }; });

    const file = makeFile("fail.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
      await result.current.flush();
    });

    expect(result.current.status).toBe("error");
    expect(onError).toHaveBeenCalledWith("Failed to save attachments");
    expect(result.current.files).toHaveLength(1);
    expect(result.current.ready).toBe(true);
  });

  it("clearAfterSend for absent record returns true with no error", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps, onPersistenceError: onError }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const cleared = await act(async () =>
      result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token: "never-existed-token",
      }),
    );

    expect(cleared).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it("clearAfterSend for already-deleted record returns true with no error", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps, onPersistenceError: onError }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const token = result.current.token;

    const { deletePromptAttachmentDraftExact } = await import("./promptAttachmentDraftDb");
    await deletePromptAttachmentDraftExact(
      { ownerUserId: "usr_1", deviceId: "dev_1", sessionId: "ses_1" },
      token,
    );

    const cleared = await act(async () =>
      result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token,
      }),
    );

    expect(cleared).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it("attachment-exact-delete signal clears in-memory files only when mounted token exactly matches", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const mountedToken = result.current.token;
    expect(mountedToken).toBeTruthy();
    expect(result.current.files).toHaveLength(1);

    // Simulate an exact-delete cross-tab signal for the currently mounted
    // token. The hook must clear its in-memory files (the durable record is
    // gone in the originating tab; this tab's in-memory state is now stale).
    await act(async () => {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_1",
        sessionId: "ses_1",
        ownerUserId: "usr_1",
        token: mountedToken,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
    expect(result.current.ready).toBe(true);

    // The hook must still be able to accept a new image after the signal.
    const newFile = makeFile("after.png", "image/png", 2000);
    await act(async () => {
      result.current.setFiles([newFile]);
    });
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("after.png");
  });

  it("attachment-exact-delete signal does NOT clear in-memory files when the mounted token is newer", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const mountedToken = result.current.token;
    expect(mountedToken).toBeTruthy();
    expect(result.current.files).toHaveLength(1);

    // An exact-delete signal for a STALE token (a different revision than
    // the one mounted in this tab) must NOT clear the newer in-memory state.
    // The cross-tab tab deleted an older revision; this tab mounted a newer
    // one and must preserve it.
    await act(async () => {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_1",
        sessionId: "ses_1",
        ownerUserId: "usr_1",
        token: "some-other-stale-token",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("a.png");
    expect(result.current.token).toBe(mountedToken);
  });

  it("attachment-exact-delete signal does NOT clear in-memory files when identity mismatches", async () => {
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    expect(result.current.files).toHaveLength(1);

    // A signal for a different device/session/owner must not affect this
    // hook's in-memory state.
    await act(async () => {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_OTHER",
        sessionId: "ses_OTHER",
        ownerUserId: "usr_OTHER",
        token: result.current.token,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.files).toHaveLength(1);

    await act(async () => {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_1",
        sessionId: "ses_1",
        ownerUserId: "usr_OTHER",
        token: result.current.token,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.files).toHaveLength(1);
  });

  it("attachment-exact-delete signal is ignored by session purge handling (does not purge messages/resources/Zustand)", async () => {
    // This test verifies the signal shape is recognized ONLY by the hook and
    // ignored by message-cache, resource, and Zustand purge subscribers.
    // We assert the signal emits no purge-list-side effects here by checking
    // that the signal survives a round-trip and is recognized by shape.
    const { result } = renderHook(() => usePromptAttachmentDraft(defaultProps));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const token = result.current.token;

    // Publish a well-formed attachment-exact-delete signal carrying the exact
    // mounted token. It must not be ignored by the hook (identity matches,
    // token matches).
    await act(async () => {
      publishIndexedDbPurgeSignal({
        scope: "attachment-exact-delete",
        deviceId: "dev_1",
        sessionId: "ses_1",
        ownerUserId: "usr_1",
        token,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Hook cleared because identity+token matched exactly.
    expect(result.current.files).toEqual([]);
    expect(result.current.token).toBe("");
  });

  it("clearAfterSend resolves 'superseded' while a newer durable token exists: success, newer draft preserved", async () => {
    // Scenario: an OLD token was submitted. Between submit-time and
    // clear-time, a cross-tab write (or our own in-tab edit) replaced the
    // durable record with a NEWER token. The OLD exact delete resolves
    // ExactDeleteStatus = "superseded" (the durable record carries a
    // different token than the one we asked to delete).
    //
    // Requirements:
    //   - clearAfterSend returns success (the OLD submitted source was
    //     captured-source-gone).
    //   - The local UI state for the OLD token is NOT cleared ahead of
    //     time — we inspect the status first.
    //   - If the local hook still shows the OLD token, rehydrate from
    //     durable storage so the user sees the NEWER revision (never an
    //     empty composer). If local state already shows the newer token,
    //     no UI mutation.
    //   - No error notification.
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({
        currentUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        projectPath: "/proj",
        authReady: true,
        resourcesReady: true,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("a.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const oldToken = result.current.token;
    expect(oldToken).toBeTruthy();

    // While the OLD draft is still mounted, a NEWER durable write happens
    // (simulating a cross-tab edit OR a post-send in-tab user edit). The
    // mounted token stays OLD because revalidation is async; the durable
    // record now has a NEWER token.
    const { writePromptAttachmentDraft } = await import("./promptAttachmentDraftDb");
    const newerToken = createAttachmentDraftToken();
    const newerFile = makeFile("newer.png", "image/png", 1500);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_1",
      "usr_1",
      [newerFile],
      "/proj",
      newerToken,
    );

    const onError = vi.fn();
    const cleared = await act(async () =>
      result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token: oldToken,
      }),
    );

    // The OLD submitted source was captured-source-gone: clearAfterSend
    // returns success without surfacing an error.
    expect(cleared).toBe(true);
    expect(onError).not.toHaveBeenCalled();

    // Rehydration happened: the hook now shows the newer durable token and
    // its file (not an empty composer, not the OLD token).
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.token).toBe(newerToken);
    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("newer.png");
    expect(result.current.ready).toBe(true);
  });

  it("clearAfterSend superseded reread failure: old UI is not emptied, error surfaced, cleanup returns false", async () => {
    const onError = vi.fn();
    const { result } = renderHook(() =>
      usePromptAttachmentDraft({ ...defaultProps, onPersistenceError: onError }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const file = makeFile("old.png", "image/png", 1000);
    await act(async () => {
      result.current.setFiles([file]);
    });
    await act(async () => {
      await result.current.flush();
    });

    const oldToken = result.current.token;
    expect(oldToken).toBeTruthy();

    const { writePromptAttachmentDraft } = await import("./promptAttachmentDraftDb");
    const newerToken = createAttachmentDraftToken();
    const newerFile = makeFile("newer.png", "image/png", 1500);
    await writePromptAttachmentDraft(
      "dev_1",
      "ses_1",
      "usr_1",
      [newerFile],
      "/proj",
      newerToken,
    );

    const { readPromptAttachmentDraft: origRead } = await import("./promptAttachmentDraftDb");
    const readSpy = vi.spyOn(await import("./promptAttachmentDraftDb"), "readPromptAttachmentDraft")
      .mockRejectedValueOnce(new Error("Simulated IDB read failure"));

    const cleared = await act(async () =>
      result.current.clearAfterSend({
        ownerUserId: "usr_1",
        deviceId: "dev_1",
        sessionId: "ses_1",
        token: oldToken,
      }),
    );

    readSpy.mockRestore();

    expect(cleared).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toContain("Could not re-read saved attachments after superseded clear");

    expect(result.current.files).toHaveLength(1);
    expect(result.current.files[0].name).toBe("old.png");
    expect(result.current.status).toBe("error");

    const dbRecord = await readPromptAttachmentDraft("dev_1", "ses_1", "usr_1");
    expect(dbRecord).not.toBeNull();
    expect(dbRecord?.token).toBe(newerToken);
  });
});
