import { stderr } from 'node:process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SIDE_PROTOCOL_VERSION } from './constants.js'
import { finishReadyStage, startReadyStage, writeFrame } from './frame-writer.js'
import { ToolBroker } from './tools.js'
import { verifySdk } from './sdk-runtime.js'
import { readLines } from './stdio.js'
import { SidecarSessionCatalog } from './session-catalog.js'
import { PiBridge } from './bridge.js'

async function main(): Promise<void> {
  const broker = new ToolBroker()
  const { version, pkg, SessionManager, createRuntimeFactory, createChatRuntimeFactory, createModelRuntimeFactory, reloadChatModelRuntime } = await verifySdk(broker)
  const catalog = new SidecarSessionCatalog()
  catalog.setSessionManager(SessionManager)
  catalog.setRuntimeFactory(createRuntimeFactory)
  catalog.setChatRuntimeFactory(createChatRuntimeFactory)
  catalog.setModelRuntimeFactory(createModelRuntimeFactory)
  catalog.setModelRuntimeReload(reloadChatModelRuntime)
  const bridge = new PiBridge(version, pkg, catalog, true)

    await startReadyStage('ready_write')
  try {
    await writeFrame({
      kind: 'ready',
      version: process.version,
      sdkVersion: version,
      capabilities: bridge.capabilities,
      protocolVersion: SIDE_PROTOCOL_VERSION,
    })
    await finishReadyStage('ready_write', 'succeeded')
  } catch (err) {
    await finishReadyStage('ready_write', 'failed')
    throw err
  }

  try {
    await readLines(bridge, broker)
  } finally {
    broker.shutdown()
    await bridge.dispose()
    await catalog.disposeAll()
  }
}

// Use pathToFileURL(resolve(process.argv[1])).href so paths containing spaces or
// '#' compare correctly against import.meta.url (E13).
const argv1 = process.argv[1]
if (argv1) {
  const entryHref = pathToFileURL(resolve(argv1)).href
  if (entryHref === import.meta.url) {
    main().catch((err) => {
      stderr.write(`sidecar error: ${(err as Error).message}\n`)
      process.exit(1)
    })
  }
}

// Public surface kept for tests and embedders after the source split.
export {
    SIDE_PROTOCOL_VERSION,
    EXPECTED_SDK_VERSION,
    EXPECTED_SDK_PACKAGE,
    MAX_LINE_BYTES,
    MAX_RESULT_LINE_BYTES,
    MAX_PENDING_OUTPUT_BYTES,
    MAX_PENDING_OUTPUT_FRAMES,
    MAX_CHAT_TEXT_BYTES,
    MAX_CHAT_THINKING_BYTES,
    MAX_PROMPT_ATTACHMENTS,
    MAX_PROMPT_ATTACHMENT_BYTES,
    MAX_PROMPT_ATTACHMENT_FILE_BYTES,
    MAX_PROMPT_ATTACHMENT_TEXT_BYTES,
    MAX_PROMPT_ATTACHMENT_NAME_BYTES,
    MAX_MODELS,
    MAX_PROVIDER_ID_BYTES,
    MAX_MODEL_ID_BYTES,
    MAX_MODEL_NAME_BYTES,
    MAX_MODEL_TOKEN_LIMIT,
    MAX_TOOL_CALLS_PER_MESSAGE,
    MAX_TOOL_INPUT_BYTES,
    MAX_TOOL_NOTE_BYTES,
    MAX_TOOL_OUTPUT_BYTES,
    READ_ONLY_TOOL_NAMES,
    CHAT_TOOL_NAMES,
    EXTERNAL_SESSION_POLL_MS,
    CHAT_UPDATE_THROTTLE_MS,
    MAX_SESSION_STATUS_INDEX_ENTRIES,
    SESSION_INDEX_SCAN_MS,
    MIN_SIDE_OPERATION_CONCURRENCY,
    MAX_SIDE_OPERATION_CONCURRENCY,
    MIN_SIDE_OPERATION_QUEUE,
    MAX_SIDE_OPERATION_QUEUE,
    MAX_CONCURRENT_SIDE_REQUESTS,
    MAX_QUEUED_SIDE_REQUESTS,
} from './constants.js'
export type {
    SidecarCapabilities,
    SidecarOperation,
    PiProjectResult,
    PiSessionResult,
    PiSessionForkResult,
    PiSessionStatusRef,
    Frame,
    PiModelResult,
    PiThinkingLevel,
    PiModelRef,
    PiToolCallResult,
    PiContextUsageSnapshot,
    PiPromptAttachment,
    PiPromptImage,
    ToolRuntimeRef,
    PiChatMessageError,
    PiChatMessage,
    PiSideOperationLimits,
} from './types.js'
export { activeKey } from './util.js'
export { normalizeTextMessages } from './chat-messages.js'
export { parsePromptAttachments, preparePromptAttachments } from './prompt-attachments.js'
export { forkEntryIDForMessage, publicMessageID, userMessageText } from './chat-messages.js'
export { SessionBranchError } from './errors.js'
export { sanitizeModels } from './models.js'
export { selectChatDeltaBase } from './chat-delta.js'
export { SidecarSessionCatalog } from './session-catalog.js'
export { PiBridge } from './bridge.js'
export { ToolBroker, createBrokerBackedTools, createChatTools, createConfinedReadOnlyTools, discoverUserExtensionPaths } from './tools.js'
export { createChatModelsFileWatcher, createStaticCredentialStore, staticChatModelsPath } from './sdk-runtime.js'
export { createFrameWriter } from './frame-writer.js'
export { readLines } from './stdio.js'
