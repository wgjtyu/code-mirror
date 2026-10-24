import { createInterface } from 'node:readline'
import { stdin } from 'node:process'
import type { Readable } from 'node:stream'
import { MAX_CONCURRENT_SIDE_REQUESTS, MAX_LINE_BYTES, MAX_QUEUED_SIDE_REQUESTS } from './constants.js'
import { asRecord } from './util.js'
import { writeFrame, writeResultFrame } from './frame-writer.js'
import type { PiBridge } from './bridge.js'
import type { ToolBroker } from './tools.js'
import type { Frame, PiSideOperationLimits } from './types.js'

export interface RequestFrame {
  type: 'request'
  id: string
  operation?: string
  params?: Record<string, unknown>
}

export interface CancelFrame {
  type: 'cancel'
  id: string
}

export function isRequestFrame(value: unknown): value is RequestFrame {
  const record = asRecord(value)
  if (!record) return false
  return record.type === 'request' && typeof record.id === 'string'
}

export function isCancelFrame(value: unknown): value is CancelFrame {
  const record = asRecord(value)
  if (!record) return false
  return record.type === 'cancel' && typeof record.id === 'string'
}

// MAX_PENDING_REQUESTS bounds the number of concurrently registered request
// controllers. A slow or unresponsive sidecar (or a client that fires many
// requests without reading responses) cannot make the bridge accumulate
// unbounded in-flight state: once the limit is reached, new requests are
// rejected with a correlated 503-ish error frame instead of being queued. This
// bounds the per-request AbortController/map-entry memory. The serialized
// promise chain (one catalog mutation at a time) and listAll()'s full directory
// scan remain residual local-memory risks that are bounded elsewhere (request
// body limits, MAX_LINE_BYTES) but not eliminated.
export const MAX_PENDING_REQUESTS = 64

// readLines reads stdio v2 frames. Ordinary requests are dispatched through a
// serialized promise chain (one at a time) so catalog mutations are not
// concurrent. Bounded approval.review and read-only model.catalog operations
// run beside the active chat request: approval review would otherwise deadlock,
// while settings catalog reads must not time out behind a long prompt. These
// side operations use a slot pool whose live bounds come from
// bridge.sideOperationLimits; requests above the pool wait in a FIFO instead of
// failing immediately, because a rejected review costs a human approval.
// limits.set is a control operation: it applies immediately, even when every
// slot and queue entry is busy. Each request carries its own AbortController
// registered by id. Cancel frames abort the matching controller immediately.
// The returned promise resolves only after both the queue and concurrent
// operations drain.
export async function readLines(bridge: Pick<PiBridge, 'handle'> & Partial<Pick<PiBridge, 'sideOperationLimits' | 'watchSideOperationLimits'>>, broker: ToolBroker, input: Readable = stdin, write: (frame: Frame) => Promise<void> = writeFrame): Promise<void> {
    const rl = createInterface({ input, terminal: false, crlfDelay: Infinity })
  const controllers = new Map<string, AbortController>()
  let queue: Promise<void> = Promise.resolve()
  const running = new AbortController()
  const pending = { count: 0 }
  const concurrentOperations = new Set<Promise<void>>()
  let concurrentOperationError: unknown
  // Side-operation slot pool and its FIFO wait queue. Only the reader loop and
  // the operation finally blocks touch this state. A granted slot transfers
  // directly to the oldest waiter, so the counter changes only when a released
  // slot returns to the pool. The bounds object is shared with the bridge so
  // limits.set can reconfigure the pool in place.
  const sideLimits: PiSideOperationLimits = bridge.sideOperationLimits ?? {
    maxConcurrent: MAX_CONCURRENT_SIDE_REQUESTS,
    maxQueued: MAX_QUEUED_SIDE_REQUESTS,
  }
  let activeSideOperations = 0
  const sideSlotWaiters: Array<() => void> = []

  // admitSideWaiters grants waiters into every slot newly opened by a limits
  // change. It is a no-op when the pool is full.
  const admitSideWaiters = () => {
    while (sideSlotWaiters.length > 0 && activeSideOperations < sideLimits.maxConcurrent) {
      const next = sideSlotWaiters.shift()
      if (!next) break
      activeSideOperations++
      next()
    }
  }
  const stopWatchingSideLimits = bridge.watchSideOperationLimits?.(admitSideWaiters)

  // acquireSideSlot claims one side-operation slot. It resolves true when a
  // slot is granted, and false when the request is canceled while waiting or
  // when the wait queue is full. A granted slot must be released exactly once.
  const acquireSideSlot = (signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false)
    if (activeSideOperations < sideLimits.maxConcurrent) {
      activeSideOperations++
      return Promise.resolve(true)
    }
    if (sideSlotWaiters.length >= sideLimits.maxQueued) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const grant = () => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        const index = sideSlotWaiters.indexOf(grant)
        if (index >= 0) sideSlotWaiters.splice(index, 1)
        resolve(false)
      }
      sideSlotWaiters.push(grant)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  // releaseSideSlot returns a finished slot to the pool and admits the oldest
  // waiters while capacity allows, so a lowered limit drains naturally and a
  // raised limit admits immediately.
  const releaseSideSlot = () => {
    activeSideOperations = Math.max(0, activeSideOperations - 1)
    admitSideWaiters()
  }

  // writeCanceled 为已取消的请求写出唯一一个关联终态帧，方便读取端结算。
  const writeCanceled = (id: string) => write({ kind: 'result', id, ok: false, status: 499, body: { error: 'canceled' } })

  // runRequest 执行一次已登记的操作。取消检查放在调用前后，保证取消的请求
  // 只得到 canceled 终态，不会同时写出结果帧。
  const runRequest = async (id: string, op: string, params: Record<string, unknown>, controller: AbortController): Promise<void> => {
    if (controller.signal.aborted) {
      await writeCanceled(id)
      return
    }
    const { status, body, ok } = await bridge.handle(op, params, controller.signal)
    if (controller.signal.aborted) {
      await writeCanceled(id)
      return
    }
    await writeResultFrame(id, ok, status, body, write)
  }

    let readFailed = false
    try {
  for await (const line of rl) {
    if (running.signal.aborted) break
    if (line.length === 0) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        await write({ kind: 'error', error: 'line too long' })
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
        await write({ kind: 'error', id: undefined, error: 'malformed request' })
      continue
    }
    if (asRecord(parsed)?.type === 'tool_result') {
      const outcome = broker.handleResult(parsed)
        if (outcome !== 'settled') await write({ kind: 'error', error: outcome === 'unknown' ? 'unknown tool result' : 'malformed tool result' })
      continue
    }
    if (isCancelFrame(parsed)) {
      // Abort the controller for this id immediately so the queued handler (or
      // an in-flight bridge.handle) short-circuits on signal.aborted. Keep the
      // controller registered and the count reserved until the queued/running
      // operation actually settles, so the id cannot be reused and the count
      // stays accurate. The terminal frame emitted on settlement (below) clears
      // the reservation exactly once.
      const ctl = controllers.get(parsed.id)
      if (ctl) {
        ctl.abort()
      }
      continue
    }
    if (!isRequestFrame(parsed)) {
      const id = asRecord(parsed)?.id as string | undefined
        await write({ kind: 'error', id, error: 'malformed request' })
      continue
    }
    if (typeof parsed.operation !== 'string' || parsed.operation === '') {
        await write({ kind: 'error', id: parsed.id, error: 'malformed request' })
      continue
    }
    if (controllers.has(parsed.id)) {
      // A request with this id is already in flight; reject the duplicate so a
      // stale controller is never silently overwritten.
        await write({ kind: 'error', id: parsed.id, error: 'duplicate request id' })
      continue
    }
    if (pending.count >= MAX_PENDING_REQUESTS) {
      // Bounded queue: refuse rather than accumulate unbounded in-flight state.
        await write({ kind: 'error', id: parsed.id, error: 'too many pending requests' })
      continue
    }
    const runsConcurrently = parsed.operation === 'approval.review' || parsed.operation === 'model.catalog'
    // limits.set is a control operation. It bypasses the serialized queue and
    // the slot pool so a settings change applies at once, even under overload.
    const runsImmediately = parsed.operation === 'limits.set'
    const controller = new AbortController()
    controllers.set(parsed.id, controller)
    pending.count++
    const id = parsed.id
    const op = parsed.operation
    const params = (parsed.params ?? {}) as Record<string, unknown>
    if (runsConcurrently || runsImmediately) {
      // Approval review and the read-only settings catalog bypass the serialized
      // request queue. They run inside the bounded slot pool and wait in its
      // FIFO when every slot is busy. limits.set runs outside the pool as well.
      const operation = (async () => {
        try {
          if (runsImmediately) {
            await runRequest(id, op, params, controller)
            return
          }
          if (!(await acquireSideSlot(controller.signal))) {
            if (controller.signal.aborted) {
              await writeCanceled(id)
            } else {
              await writeResultFrame(id, false, 503, {
                error: op === 'approval.review' ? 'reviewer_capacity_limited' : 'concurrent operation limit reached',
              }, write)
            }
            return
          }
          try {
            await runRequest(id, op, params, controller)
          } finally {
            releaseSideSlot()
          }
        } finally {
          if (controllers.get(id) === controller) {
            controllers.delete(id)
            pending.count = Math.max(0, pending.count - 1)
          }
        }
      })()
      concurrentOperations.add(operation)
      void operation.then(
        () => concurrentOperations.delete(operation),
        (error) => {
          concurrentOperations.delete(operation)
          concurrentOperationError = error
          running.abort()
          rl.close()
        },
      )
      continue
    }
    queue = queue.then(async () => {
      try {
        // Keep the controller registered until past the abort check so a cancel
        // arriving while a request is in flight can still find and abort it.
        await runRequest(id, op, params, controller)
      } finally {
        // Release the reservation exactly once, and only if this exact
        // controller still owns the id (a newer duplicate must not be
        // released). This is the single decrement point, so pending.count
        // stays accurate across normal, canceled, and duplicate-rejected paths.
        if (controllers.get(id) === controller) {
          controllers.delete(id)
          pending.count = Math.max(0, pending.count - 1)
        }
      }
    })
    void queue.catch(() => {
        running.abort()
        rl.close()
    })
  }
    } catch (error) {
        readFailed = true
        throw error
    } finally {
        running.abort()
        controllers.forEach((ctl) => ctl.abort())
        controllers.clear()
        stopWatchingSideLimits?.()
        broker.shutdown()
        rl.close()
        // Drain on every exit, without replacing a read/write error with a later
        // cancellation-result write failure from the execution queue.
        if (readFailed) {
          await queue.catch(() => undefined)
          await Promise.allSettled([...concurrentOperations])
        } else {
          await queue
          await Promise.all([...concurrentOperations])
          if (concurrentOperationError) throw concurrentOperationError
        }
    }
}
