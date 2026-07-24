import { useEffect, useRef, useState } from "react";
import { Alert, Badge, Box, Button, Group, Loader, Select, Stack, Text } from "@mantine/core";
import { decodeMessageBlobUtf8, fetchMessageBlobChunk, isMessageBlobDescriptor, type MessageBlobDescriptor } from "./api";

export type MessageBlobLocation = { deviceId: string; projectPath: string; sessionId: string; messageId: string; partId: string };
type Entry = { descriptor: MessageBlobDescriptor; label: string; path: string };
type NavigationMode = "initial" | "next" | "previous" | "reload";
type FailedRequest = { targetOffset: number; navigationMode: NavigationMode };

export function extractMessageBlobEntries(metadata: unknown, rootLabel = "metadata"): Entry[] {
  const entries: Entry[] = [];
  const seen = new WeakSet<object>();
  function visit(value: unknown, path: string, parent?: Record<string, unknown>) {
    if (isMessageBlobDescriptor(value)) {
      const displayPath = path.replace(/^\.?(?:state\.)?/, "");
      entries.push({ descriptor: value, path, label: fileLabel(parent, displayPath) });
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${path}[${index}]`));
    else {
      const record = value as Record<string, unknown>;
      Object.keys(record).sort().forEach((key) => visit(record[key], path ? `${path}.${key}` : key, record));
    }
  }
  visit(metadata, rootLabel);
  return entries.sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path));
}

function fileLabel(parent: Record<string, unknown> | undefined, path: string) {
  const file = parent && (typeof parent.filePath === "string" ? parent.filePath : typeof parent.path === "string" ? parent.path : typeof parent.name === "string" ? parent.name : "");
  return file ? `${file} · ${path.split(".").pop()}` : path;
}

function humanBytes(value: number) { return `${value.toLocaleString()} bytes`; }
function locationAvailable(location: MessageBlobLocation) { return Boolean(location.deviceId && location.projectPath && location.sessionId && location.messageId && location.partId); }

export function MessageBlobViewer({ metadata, location, rootLabel = "metadata" }: { metadata: unknown; location: MessageBlobLocation; rootLabel?: string }) {
  const entries = extractMessageBlobEntries(metadata, rootLabel);
  const [selected, setSelected] = useState(0);
  const [text, setText] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [history, setHistory] = useState<number[]>([]);
  const [chunk, setChunk] = useState<{ nextOffset: number; eof: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [failedRequest, setFailedRequest] = useState<FailedRequest | null>(null);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const entry = entries[selected];
  const available = locationAvailable(location);

  useEffect(() => { if (selected >= entries.length) setSelected(0); }, [entries.length, selected]);
  useEffect(() => {
    controller.current?.abort();
    sequence.current += 1;
    setLoading(false); setText(null); setOffset(0); setHistory([]); setChunk(null); setError(""); setFailedRequest(null);
  }, [selected, entry?.descriptor.blobID, location.deviceId, location.projectPath, location.sessionId, location.messageId, location.partId]);
  useEffect(() => () => controller.current?.abort(), []);

  if (!entry) return null;

  async function load(targetOffset: number, navigationMode: NavigationMode) {
    controller.current?.abort();
    const requestSequence = ++sequence.current;
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true); setError(""); setFailedRequest(null);
    try {
      if (!available) throw new Error("Blob location is unavailable");
      const result = await fetchMessageBlobChunk(location.deviceId, { ...location, descriptor: entry.descriptor, offset: targetOffset }, { signal: abort.signal });
      if (requestSequence !== sequence.current) return;
      const decoded = decodeMessageBlobUtf8(result.bytes, result.eof);
      const safeEnd = result.offset + decoded.nextOffset;
      if (!result.eof && safeEnd <= result.offset) throw new Error("Blob chunk made no UTF-8 progress");
      setText(decoded.text); setOffset(result.offset); setChunk({ nextOffset: safeEnd, eof: result.eof && safeEnd === result.nextOffset });
      if (navigationMode === "next") setHistory((current) => [...current, offset]);
      if (navigationMode === "previous") setHistory((current) => current.slice(0, -1));
    } catch (caught) {
      if (requestSequence !== sequence.current || (caught as Error).name === "AbortError") return;
      setError(caught instanceof Error ? caught.message : "Failed to load blob");
      setFailedRequest({ targetOffset, navigationMode });
    } finally {
      if (requestSequence === sequence.current) setLoading(false);
    }
  }

  const retry = failedRequest && (() => load(failedRequest.targetOffset, failedRequest.navigationMode));
  return (
    <Box className="message-blob-viewer"><Stack gap="xs">
      {entries.length > 1 && <Select aria-label="Select message blob" value={String(selected)} onChange={(value) => setSelected(Number(value || 0))} data={entries.map((item, index) => ({ value: String(index), label: item.label }))} />}
      <Group gap="xs"><Badge variant="light">{entry.descriptor.field}</Badge><Text size="xs" c="dimmed">{humanBytes(entry.descriptor.size)}</Text></Group>
      {text === null && entry.descriptor.preview && <Box><Text size="xs" c="dimmed">Preview</Text><pre>{entry.descriptor.preview}</pre></Box>}
      {!available && <Text size="xs" c="dimmed">Full content is unavailable for this session.</Text>}
      {text !== null && <Box><Text size="xs" c="dimmed">Bytes {offset.toLocaleString()}–{(chunk?.nextOffset ?? offset).toLocaleString()} of {humanBytes(entry.descriptor.size)}</Text><pre>{text}</pre></Box>}
      {error && <Alert color="red" title="Blob unavailable">{error} <Button size="compact-xs" variant="subtle" onClick={retry || undefined} disabled={loading}>Retry</Button></Alert>}
      {loading && <Group gap="xs"><Loader size="xs" /><Text size="xs">Loading...</Text></Group>}
      <Group gap="xs">
        <Button size="xs" onClick={() => load(offset, text === null ? "initial" : "reload")} disabled={loading || !available}>{text === null ? "Load chunk" : "Reload chunk"}</Button>
        <Button size="xs" variant="default" onClick={() => { const previous = history.at(-1); if (previous !== undefined) load(previous, "previous"); }} disabled={loading || history.length === 0}>Previous</Button>
        <Button size="xs" variant="default" onClick={() => { if (chunk) load(chunk.nextOffset, "next"); }} disabled={loading || text === null || chunk?.eof === true}>Next</Button>
      </Group>
    </Stack></Box>
  );
}
