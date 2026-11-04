import { MAX_PROMPT_ATTACHMENT_BYTES, MAX_PROMPT_ATTACHMENT_FILE_BYTES, MAX_PROMPT_ATTACHMENT_NAME_BYTES, MAX_PROMPT_ATTACHMENT_TEXT_BYTES, MAX_PROMPT_ATTACHMENTS } from './constants.js'
import { PromptAttachmentError } from './errors.js'
import type { PiPromptAttachment, PiPromptImage } from './types.js'

const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const TEXT_MIME = 'text/plain'

export interface ParsedPromptAttachments {
    attachments: PiPromptAttachment[]
    error?: string
}

export interface PreparedPromptAttachments {
    prompt: string
    images: PiPromptImage[]
}

// parsePromptAttachments validates the sidecar wire shape. It runs before the
// session runtime is touched, so malformed Web input fails with a 400.
export function parsePromptAttachments(value: unknown): ParsedPromptAttachments {
    if (value === undefined) return { attachments: [] }
    if (!Array.isArray(value) || value.length > MAX_PROMPT_ATTACHMENTS) return { attachments: [], error: 'invalid chat attachments' }
    const attachments: PiPromptAttachment[] = []
    for (const entry of value) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { attachments: [], error: 'invalid chat attachment' }
        const record = entry as Record<string, unknown>
        const keys = Object.keys(record).sort()
        if (keys.length !== 3 || keys[0] !== 'dataBase64' || keys[1] !== 'mime' || keys[2] !== 'name') {
            return { attachments: [], error: 'invalid chat attachment' }
        }
        const name = record.name
        const mime = record.mime
        const dataBase64 = record.dataBase64
        if (typeof name !== 'string' || typeof mime !== 'string' || typeof dataBase64 !== 'string') {
            return { attachments: [], error: 'invalid chat attachment' }
        }
        if (!validAttachmentName(name) || (mime !== TEXT_MIME && !SUPPORTED_IMAGE_MIMES.has(mime))) {
            return { attachments: [], error: 'unsupported chat attachment' }
        }
        if (!validBase64(dataBase64)) return { attachments: [], error: 'invalid chat attachment data' }
        attachments.push({ name, mime, dataBase64 })
    }
    return { attachments }
}

// preparePromptAttachments mirrors Pi's CLI @file behavior: images become
// native image content, text files become <file> blocks. Non-image binary files
// are rejected because Pi cannot pass them to a model safely.
export function preparePromptAttachments(prompt: string, attachments: PiPromptAttachment[]): PreparedPromptAttachments {
    if (attachments.length > MAX_PROMPT_ATTACHMENTS) throw new PromptAttachmentError('invalid_chat_attachment', 'invalid chat attachments')
    let remainingTotal = MAX_PROMPT_ATTACHMENT_BYTES
    let fileText = ''
    const images: PiPromptImage[] = []
    for (const attachment of attachments) {
        const bytes = Buffer.from(attachment.dataBase64, 'base64')
        // 重新编码必须与输入完全一致，拒绝非规范 base64。
        if (bytes.length === 0 || bytes.length > MAX_PROMPT_ATTACHMENT_FILE_BYTES || bytes.toString('base64') !== attachment.dataBase64) {
            throw new PromptAttachmentError('invalid_chat_attachment', 'invalid chat attachment data')
        }
        remainingTotal -= bytes.length
        if (remainingTotal < 0) throw new PromptAttachmentError('chat_attachment_too_large', 'chat attachments too large')
        if (attachment.mime === TEXT_MIME) {
            if (bytes.length > MAX_PROMPT_ATTACHMENT_TEXT_BYTES) throw new PromptAttachmentError('chat_attachment_too_large', 'chat text attachment too large')
            let text: string
            try {
                text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
            } catch {
                throw new PromptAttachmentError('chat_attachment_not_text', 'chat attachment is not text')
            }
            if (text.includes('\x00')) throw new PromptAttachmentError('chat_attachment_not_text', 'chat attachment is not text')
            fileText += `<file name="${escapeFileName(attachment.name)}">\n${text}\n</file>\n`
            continue
        }
        if (!imageMimeMatches(attachment.mime, bytes)) throw new PromptAttachmentError('invalid_chat_image', 'invalid chat image attachment')
        images.push({ type: 'image', data: attachment.dataBase64, mimeType: attachment.mime })
        fileText += `<file name="${escapeFileName(attachment.name)}"></file>\n`
    }
    const combined = [prompt, fileText.trimEnd()].filter((value) => value.length > 0).join('\n')
    if (combined.includes('\x00')) throw new PromptAttachmentError('invalid_chat_prompt', 'invalid chat prompt')
    return { prompt: combined, images }
}

function validAttachmentName(name: string): boolean {
    if (name.length === 0 || Buffer.byteLength(name, 'utf8') > MAX_PROMPT_ATTACHMENT_NAME_BYTES || name.trim().length === 0) return false
    for (const char of name) {
        if (char === '/' || char === '\\' || char === '\x00' || char === '\n' || char === '\r' || char === '\t') return false
    }
    return true
}

function validBase64(value: string): boolean {
    if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false
    return Buffer.from(value, 'base64').toString('base64') === value
}

function imageMimeMatches(mime: string, bytes: Buffer): boolean {
    switch (mime) {
        case 'image/png':
            return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
        case 'image/jpeg':
            return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        case 'image/gif': {
            const header = bytes.length >= 6 ? bytes.subarray(0, 6).toString('ascii') : ''
            return header === 'GIF87a' || header === 'GIF89a'
        }
        case 'image/webp':
            return bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
        default:
            return false
    }
}

function escapeFileName(name: string): string {
    return name.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
