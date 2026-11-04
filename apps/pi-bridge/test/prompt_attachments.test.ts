import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePromptAttachments, preparePromptAttachments, PiBridge, SidecarSessionCatalog } from '../dist/main.js'

const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
const textBase64 = Buffer.from('line one\nline two', 'utf8').toString('base64')

test('prompt attachment parsing rejects unknown shapes and mimes', () => {
    assert.deepEqual(parsePromptAttachments(undefined), { attachments: [] })
    for (const value of [null, {}, 'image', [{ name: 'a.txt', mime: 'text/plain' }], [{ name: 'a.txt', mime: 'application/pdf', dataBase64: textBase64 }], [{ name: '../a.txt', mime: 'text/plain', dataBase64: textBase64 }], [{ name: 'a.txt', mime: 'text/plain', dataBase64: 'aGVsbG8' }]]) {
        const parsed = parsePromptAttachments(value)
        assert.equal(parsed.attachments.length, 0)
        assert.ok(parsed.error)
    }
    assert.deepEqual(parsePromptAttachments([{ name: 'a.txt', mime: 'text/plain', dataBase64: textBase64 }]).attachments, [{ name: 'a.txt', mime: 'text/plain', dataBase64: textBase64 }])
})

test('prompt attachments become images and bounded text file blocks', () => {
    const prepared = preparePromptAttachments('inspect these', [
        { name: 'shot.png', mime: 'image/png', dataBase64: pngBase64 },
        { name: 'notes & <draft>.txt', mime: 'text/plain', dataBase64: textBase64 },
    ])
    assert.equal(prepared.images.length, 1)
    assert.deepEqual(prepared.images[0], { type: 'image', data: pngBase64, mimeType: 'image/png' })
    assert.match(prepared.prompt, /^inspect these\n/)
    assert.match(prepared.prompt, /<file name="shot\.png"><\/file>/)
    assert.match(prepared.prompt, /<file name="notes &amp; &lt;draft&gt;\.txt">\nline one\nline two\n<\/file>/)
})

test('prompt attachments reject binary text and mismatched image bytes', () => {
    const binary = Buffer.from([0x00, 0xff, 0xfe]).toString('base64')
    assert.throws(() => preparePromptAttachments('', [{ name: 'a.txt', mime: 'text/plain', dataBase64: binary }]), /not text/)
    const notPng = Buffer.from('not a png').toString('base64')
    assert.throws(() => preparePromptAttachments('', [{ name: 'a.png', mime: 'image/png', dataBase64: notPng }]), /invalid chat image/)
})

test('bridge chat.prompt forwards image and text attachments to Pi', async () => {
    const catalog = new SidecarSessionCatalog()
    const manager = { getSessionId: () => 'pi_chat', getCwd: () => '/work/proj' }
    let receivedText = ''
    let receivedImages: unknown
    catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => ({
        session: {
            abort: async () => {},
            state: { messages: [] },
            prompt: async (text: string, options?: { images?: unknown; preflightResult?: (accepted: boolean) => void }) => {
                receivedText = text
                receivedImages = options?.images
                options?.preflightResult?.(true)
            },
        },
        dispose: async () => {},
    }))
    const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
    assert.equal((await bridge.handle('session.create', { cwd: '/work/proj' })).ok, true)
    const result = await bridge.handle('chat.prompt', {
        cwd: '/work/proj',
        sessionId: 'pi_chat',
        prompt: 'look',
        attachments: [
            { name: 'shot.png', mime: 'image/png', dataBase64: pngBase64 },
            { name: 'note.txt', mime: 'text/plain', dataBase64: textBase64 },
        ],
    })
    assert.equal(result.ok, true)
    assert.match(receivedText, /^look\n/)
    assert.match(receivedText, /<file name="note\.txt">/)
    assert.deepEqual(receivedImages, [{ type: 'image', data: pngBase64, mimeType: 'image/png' }])
})

test('bridge rejects malformed prompt attachments before touching the runtime', async () => {
    const catalog = new SidecarSessionCatalog()
    const manager = { getSessionId: () => 'pi_chat', getCwd: () => '/work/proj' }
    let prompts = 0
    catalog.setSessionManager({ create: () => manager, open: () => manager, list: async () => [], listAll: async () => [] } as never)
    catalog.setRuntimeFactory(async () => ({ session: { abort: async () => {}, state: { messages: [] } }, dispose: async () => {} }))
    catalog.setChatRuntimeFactory(async () => ({
        session: { abort: async () => {}, state: { messages: [] }, prompt: async () => { prompts++ } },
        dispose: async () => {},
    }))
    const bridge = new PiBridge('0.84.1', '@earendil-works/pi-coding-agent', catalog, true)
    assert.equal((await bridge.handle('session.create', { cwd: '/work/proj' })).ok, true)
    const result = await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'x', attachments: [{ name: 'a.txt', mime: 'application/pdf', dataBase64: textBase64 }] })
    assert.equal(result.status, 400)
    const binaryText = Buffer.from([0x00, 0xff, 0xfe]).toString('base64')
    const binary = await bridge.handle('chat.prompt', { cwd: '/work/proj', sessionId: 'pi_chat', prompt: 'x', attachments: [{ name: 'a.txt', mime: 'text/plain', dataBase64: binaryText }] })
    assert.equal(binary.status, 400)
    assert.deepEqual(binary.body, { error: 'chat_attachment_not_text' })
    assert.equal(prompts, 0)
})
