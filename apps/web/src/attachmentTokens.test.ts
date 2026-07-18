import { describe, expect, it } from "vitest";
import { extractAttachmentEnvelopes, formatAttachmentSize } from "./attachmentTokens";
import { codeMirrorAttachmentType } from "./api";

describe("extractAttachmentEnvelopes", () => {
  it("extracts envelope from direct object output", () => {
    const output = {
      type: codeMirrorAttachmentType,
      token: "abc123",
      filename: "report.pdf",
      mime: "application/pdf",
      size: 12345,
    };
    const result = extractAttachmentEnvelopes(output);
    expect(result).toHaveLength(1);
    expect(result[0].token).toBe("abc123");
    expect(result[0].filename).toBe("report.pdf");
  });

  it("extracts envelope from JSON string output", () => {
    const output = JSON.stringify({
      type: codeMirrorAttachmentType,
      token: "def456",
      filename: "data.csv",
      mime: "text/csv",
      size: 99,
    });
    const result = extractAttachmentEnvelopes(output);
    expect(result).toHaveLength(1);
    expect(result[0].token).toBe("def456");
  });

  it("extracts envelope from MCP text-content wrapper", () => {
    const output = {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            type: codeMirrorAttachmentType,
            token: "ghi789",
            filename: "image.png",
            mime: "image/png",
            size: 1000,
          }),
        },
      ],
    };
    const result = extractAttachmentEnvelopes(output);
    expect(result).toHaveLength(1);
    expect(result[0].filename).toBe("image.png");
  });

  it("extracts multiple envelopes from an array", () => {
    const output = [
      {
        type: codeMirrorAttachmentType,
        token: "aaa",
        filename: "a.pdf",
        mime: "application/pdf",
        size: 1,
      },
      {
        type: codeMirrorAttachmentType,
        token: "bbb",
        filename: "b.json",
        mime: "application/json",
        size: 2,
      },
    ];
    const result = extractAttachmentEnvelopes(output);
    expect(result).toHaveLength(2);
  });

  it("ignores objects that do not match the envelope shape", () => {
    const output = { some: "thing", unrelated: true };
    expect(extractAttachmentEnvelopes(output)).toHaveLength(0);
  });

  it("ignores non-code-mirror types", () => {
    const output = { type: "other-envelope", token: "x" };
    expect(extractAttachmentEnvelopes(output)).toHaveLength(0);
  });

  it("handles null/undefined gracefully", () => {
    expect(extractAttachmentEnvelopes(null)).toHaveLength(0);
    expect(extractAttachmentEnvelopes(undefined)).toHaveLength(0);
  });
});

describe("formatAttachmentSize", () => {
  it("formats bytes", () => {
    expect(formatAttachmentSize(0)).toBe("0 B");
    expect(formatAttachmentSize(500)).toBe("500 B");
  });
  it("formats kilobytes", () => {
    expect(formatAttachmentSize(1536)).toBe("1.5 KB");
  });
  it("formats megabytes", () => {
    expect(formatAttachmentSize(1048576 * 2)).toBe("2.0 MB");
  });
});
