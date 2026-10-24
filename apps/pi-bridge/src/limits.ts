import { MAX_SIDE_OPERATION_CONCURRENCY, MAX_SIDE_OPERATION_QUEUE, MIN_SIDE_OPERATION_CONCURRENCY, MIN_SIDE_OPERATION_QUEUE } from './constants.js'
import type { PiSideOperationLimits } from './types.js'

export function validSideOperationLimits(value: PiSideOperationLimits): boolean {
  return Number.isInteger(value.maxConcurrent) && value.maxConcurrent >= MIN_SIDE_OPERATION_CONCURRENCY && value.maxConcurrent <= MAX_SIDE_OPERATION_CONCURRENCY &&
    Number.isInteger(value.maxQueued) && value.maxQueued >= MIN_SIDE_OPERATION_QUEUE && value.maxQueued <= MAX_SIDE_OPERATION_QUEUE
}
