import { describe, expect, it } from "vitest";
import {
  MAX_PROMPT_ATTACHMENT_TEXT_BYTES,
  formatPromptAttachmentSize,
  preparePromptAttachmentFiles,
} from "./promptAttachments";

describe("preparePromptAttachmentFiles", () => {
  it("encodes text files and keeps display metadata", async () => {
    const file = new File(["hello\nworld"], "notes.txt", { type: "text/plain", lastModified: 10 });
    const attachments = await preparePromptAttachmentFiles([file], []);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ name: "notes.txt", mime: "text/plain", kind: "text", size: 11 });
    expect(atob(attachments[0].dataBase64)).toBe("hello\nworld");
  });

  it("accepts text files with no MIME type and sanitizes path separators", async () => {
    const file = new File(["readme"], "../readme.md", { type: "", lastModified: 11 });
    const attachments = await preparePromptAttachmentFiles([file], []);
    expect(attachments[0].name).toBe(".._readme.md");
  });

  it("rejects binary files, empty files, and oversized text files", async () => {
    await expect(preparePromptAttachmentFiles([new File([new Uint8Array([0, 255, 254])], "image.bin")], [])).rejects.toThrow(/not a supported image or text/);
    await expect(preparePromptAttachmentFiles([new File([], "empty.txt", { type: "text/plain" })], [])).rejects.toThrow(/is empty/);
    const large = new File(["x".repeat(MAX_PROMPT_ATTACHMENT_TEXT_BYTES + 1)], "large.log", { type: "text/plain" });
    await expect(preparePromptAttachmentFiles([large], [])).rejects.toThrow(/Text files must be under 128 KB/);
  });

  it("skips duplicate files and enforces the attachment count", async () => {
    const first = new File(["a"], "a.txt", { type: "text/plain", lastModified: 1 });
    const current = await preparePromptAttachmentFiles([first], []);
    const duplicate = await preparePromptAttachmentFiles([first], current);
    expect(duplicate).toHaveLength(1);
    const files = [1, 2, 3, 4, 5].map((index) => new File([String(index)], `${index}.txt`, { type: "text/plain", lastModified: index }));
    await expect(preparePromptAttachmentFiles(files, [])).rejects.toThrow(/up to 4 files/);
  });
});

describe("formatPromptAttachmentSize", () => {
  it("formats bytes, kilobytes, and megabytes", () => {
    expect(formatPromptAttachmentSize(512)).toBe("512 B");
    expect(formatPromptAttachmentSize(2048)).toBe("2.0 KB");
    expect(formatPromptAttachmentSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });
});
