import { stdout } from 'node:process'
import type { Writable } from 'node:stream'
import { MAX_PENDING_OUTPUT_BYTES, MAX_PENDING_OUTPUT_FRAMES, MAX_RESULT_LINE_BYTES } from './constants.js'
import type { Frame, ReadyStage, ReadyStageOutcome, ToolCancelFrame, ToolRequestFrame } from './types.js'

export function createFrameWriter(output: Writable): (frame: Frame | ToolRequestFrame | ToolCancelFrame) => Promise<void> {
    let tail = Promise.resolve()
    let pendingBytes = 0
    let pendingFrames = 0
    return (frame) => {
        const line = JSON.stringify(frame) + '\n'
        const bytes = Buffer.byteLength(line, 'utf8')
        if (pendingFrames >= MAX_PENDING_OUTPUT_FRAMES || pendingBytes + bytes > MAX_PENDING_OUTPUT_BYTES) {
            return Promise.reject(new Error('output_queue_full'))
        }
        pendingBytes += bytes
        pendingFrames++
        // Every producer shares this FIFO, including results and reverse tool frames.
        const run = tail.then(() => new Promise<void>((resolve, reject) => {
            let written = false
            let drained = false
            const cleanup = () => {
                output.off('drain', onDrain)
                output.off('error', onError)
                output.off('close', onClose)
            }
            const finish = () => {
                if (!written || !drained) return
                cleanup()
                resolve()
            }
            const onDrain = () => { drained = true; finish() }
            const onError = () => { cleanup(); reject(new Error('output_unavailable')) }
            const onClose = () => { cleanup(); reject(new Error('output_closed')) }
            if (output.destroyed || output.writableEnded) {
                onClose()
                return
            }
            output.on('drain', onDrain)
            output.on('error', onError)
            output.on('close', onClose)
            try {
                drained = output.write(line, (error) => {
                    // Writable emits 'error' after an unsuccessful write callback.
                    if (error) return
                    written = true
                    finish()
                })
                finish()
            } catch {
                onError()
            }
        })).finally(() => {
            pendingBytes -= bytes
            pendingFrames--
        })
        tail = run.catch(() => undefined)
        return run
    }
}

export const writeFrame = createFrameWriter(stdout)

export function startReadyStage(readyStage: ReadyStage): Promise<void> {
    return writeFrame({ kind: 'diagnostic', event: 'ready_stage', readyStage, outcome: 'started' })
}

export function finishReadyStage(readyStage: ReadyStage, outcome: Exclude<ReadyStageOutcome, 'started'>): Promise<void> {
    return writeFrame({ kind: 'diagnostic', event: 'ready_stage', readyStage, outcome })
}

// writeResultFrame writes a result frame, bounding the serialized line. If the
// result body is too large to emit safely, it emits a small correlated error
// frame instead (E10).
export function writeResultFrame(id: string, ok: boolean, status: number, body: unknown, write: (frame: Frame) => Promise<void> = writeFrame): Promise<void> {
  const frame: Frame = { kind: 'result', id, ok, status, body }
  if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > MAX_RESULT_LINE_BYTES) {
    return write({ kind: 'error', id, error: 'result too large' })
  }
    return write(frame)
}
