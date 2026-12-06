/**
 * Streaming tool execution for DSH 0.2.2-rc.1.
 * NativeToolExecutor owns a ToolExecutionPipeline in this release. We reuse
 * its prepare/dispatch results and leave completion and durable batch logging
 * to that executor. Host packages are deliberately resolved by the host only.
 */
export const name = 'streaming-tool-execution'
export const inject = ['tools', 'agentLoop', 'llm']

const ABANDON_ERROR = 'tool call abandoned with its model attempt'
const OWNER = Symbol.for('mindagent.streaming-tool-execution.owner')

function objectArguments(raw) {
  try {
    const value = raw ? JSON.parse(raw) : {}
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch { return undefined }
}

function continuesBeyond(chunk, index) {
  if (!(chunk.index > index)) return false
  if (chunk.type === 'tool-call-delta') return /[^{}\s]/u.test(chunk.argumentsDelta ?? '')
  return (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && /\S/u.test(chunk.text ?? '')
}

/** Install version-specific interception, owned and restored by this Cordis fiber. */
export function apply(ctx, config) {
  const allowlist = config?.speculativeTools
  const toggle = config?.streamingToolExecution
  const enabled = typeof toggle?.get === 'function' ? toggle.get() : toggle
  if (enabled !== true || !Array.isArray(allowlist) || allowlist.length === 0) return
  const speculativeTools = new Set(allowlist)
  const maxSpeculativeCalls = config.maxSpeculativeCalls ?? 2
  if (!Number.isSafeInteger(maxSpeculativeCalls) || maxSpeculativeCalls < 1) {
    throw new RangeError('maxSpeculativeCalls must be a positive integer')
  }
  let speculativeInFlight = 0
  const tools = ctx.tools
  if (typeof tools.resolve !== 'function' || typeof tools.selectExecutor !== 'function') {
    throw new Error('streaming-tool-execution requires DSH 0.2.2-rc.1 ToolsService and NativeToolExecutor')
  }
  if (tools[OWNER]) throw new Error('streaming-tool-execution is already mounted on this tools service')
  const owner = {}
  tools[OWNER] = owner
  const logger = ctx.logger('streaming-tool-execution')
  const originalResolve = tools.resolve
  const originalExecute = tools.execute
  const resolveDescriptor = Object.getOwnPropertyDescriptor(tools, 'resolve')
  const executeDescriptor = Object.getOwnPropertyDescriptor(tools, 'execute')
  const admissions = new WeakMap()
  const steps = new Map()
  const draining = new Map()
  const pipelines = new Map()
  const batches = new Set()
  const warnedExecutors = new WeakSet()
  let disposed = false

  function abandon(state) {
    state.abandoned = true
    state.controller.abort(new Error(ABANDON_ERROR))
  }

  async function drain(state) {
    // The pump can still be waiting for an approval before publishing an outcome.
    await state.pumping
    await Promise.allSettled(state.calls.filter(entry => entry.started).map(entry => entry.outcome))
  }

  function retire(agent) {
    const state = steps.get(agent)
    if (!state) return draining.get(agent) ?? Promise.resolve()
    steps.delete(agent)
    state.signal.removeEventListener('abort', state.onAbort)
    abandon(state)
    if (config.trace === true && state.attemptId !== undefined) {
      try { logger.info(`streaming-tool-execution/step ${JSON.stringify({
        sessionId: agent.id, turn: state.turn, step: state.step, attemptId: state.attemptId,
        started: state.next, claimed: state.claimed,
        advanceMs: state.batchAt === undefined || state.firstStartAt === undefined
          ? undefined : state.batchAt - state.firstStartAt,
        outcome: state.outcome ?? 'discarded',
      })}`) } catch { /* Logging must not interrupt retirement. */ }
    }
    if (state.next === 0) return Promise.resolve()
    const previous = draining.get(agent)
    const work = Promise.allSettled([previous, drain(state)]).then(() => {})
    draining.set(agent, work)
    void work.finally(() => { if (draining.get(agent) === work) draining.delete(agent) })
    return work
  }

  function attachPipeline(executor) {
    // Other executors own program bindings and restrictions. Leave their calls
    // entirely with their provider instead of treating them as native calls.
    if (executor.constructor?.name !== 'NativeToolExecutor') {
      if (!warnedExecutors.has(executor)) {
        warnedExecutors.add(executor)
        logger.warn('streaming-tool-execution: selected executor is not NativeToolExecutor; using normal batch execution')
      }
      return undefined
    }
    const pipeline = executor.pipeline
    if (!pipeline || !['executionMode', 'prepare', 'dispatch', 'complete'].every(key => typeof pipeline[key] === 'function')) {
      throw new Error('streaming-tool-execution: incompatible DSH 0.2.2-rc.1 NativeToolExecutor pipeline')
    }
    if (pipelines.has(pipeline)) return pipelines.get(pipeline)
    const originalPrepare = pipeline.prepare
    const originalDispatch = pipeline.dispatch
    const preparedExecs = new WeakMap()
    const record = { pipeline, originalPrepare, originalDispatch }
    const prepare = async input => {
      const state = steps.get(input.agent)
      const entry = state?.byId.get(input.callId)
      if (!state?.claiming || state.record !== record
        || input.parent !== undefined || !entry?.started) {
        return originalPrepare.call(pipeline, input)
      }
      // Never dispatch an admitted body a second time during native consumption.
      if (entry.served || input.signal !== state.claimSignal
        || input.toolSet !== state.toolSet || entry.block.name !== input.name) {
        throw new Error('streaming-tool-execution: native prepare changed a speculative call')
      }
      entry.served = true
      state.claimed++
      const prepared = await entry.prepared
      if (prepared.kind === 'dispatch') preparedExecs.set(prepared.exec, entry)
      return prepared
    }
    const dispatch = exec => {
      const entry = preparedExecs.get(exec)
      if (!entry) return originalDispatch.call(pipeline, exec)
      preparedExecs.delete(exec)
      return entry.outcome
    }
    Object.assign(record, { prepare, dispatch })
    pipeline.prepare = prepare
    pipeline.dispatch = dispatch
    pipelines.set(pipeline, record)
    return record
  }

  function pump(state) {
    if (state.pumping || state.blocked || state.abandoned || state.claiming || disposed) return
    state.pumping = (async () => {
      while (!state.abandoned && !state.claiming && !disposed && state.next < state.ready) {
        const limit = ctx.agentLoop.config.maxParallelToolCalls.get()
        if (!Number.isInteger(limit) || limit < 1 || state.inFlight.size >= limit) return
        if (speculativeInFlight >= maxSpeculativeCalls) { state.blocked = true; return }
        const entry = state.calls[state.next]
        // An exclusive or invalid call is a hard boundary for speculation.
        // It and every following call wait for the native model-ordered batch.
        if (!speculativeTools.has(entry.block.name)) { state.blocked = true; return }
        state.record ??= attachPipeline(state.executor)
        if (!state.record || state.record.pipeline.executionMode(entry.input).kind !== 'parallel') {
          state.blocked = true
          return
        }
        state.next++
        state.firstStartAt ??= performance.now()
        entry.started = true
        speculativeInFlight++
        const { pipeline, originalPrepare, originalDispatch } = state.record
        entry.prepared = Promise.resolve().then(() => originalPrepare.call(pipeline, entry.input))
        entry.outcome = entry.prepared.then(prepared => prepared.kind === 'dispatch'
          ? originalDispatch.call(pipeline, prepared.exec) : prepared)
        state.inFlight.add(entry)
        void entry.outcome.catch(error => logger.warn(`streaming-tool-execution: speculative pipeline failed: ${error}`))
          .finally(() => { speculativeInFlight--; state.inFlight.delete(entry); pump(state) })
        // Policy gates remain ordered even while accepted bodies overlap.
        await entry.prepared
      }
    })().catch(error => {
      logger.warn(`streaming-tool-execution: speculative scheduling stopped: ${error}`)
      abandon(state)
    }).finally(() => {
      state.pumping = undefined
      // Settlements may have requested replenishment while the gate was awaited.
      const limit = ctx.agentLoop.config.maxParallelToolCalls.get()
      if (!state.blocked && !state.abandoned && !state.claiming && state.next < state.ready
        && Number.isInteger(limit) && limit > 0 && state.inFlight.size < limit) pump(state)
    })
  }

  const resolve = async function (context) {
    // Resolve remains the host's single evaluation of conditional activation.
    const toolSet = await originalResolve.call(this, context)
    if (context.agent && !disposed) admissions.set(context.agent, { toolSet, signal: context.signal })
    return toolSet
  }

  const execute = function (input) {
    const run = async () => {
      const state = steps.get(input.agent)
      if (!state) return originalExecute.call(this, input)
      // Service calls and nested work must not claim a model step's speculation.
      if (input.log?.turn !== state.turn || input.log?.step !== state.step) return originalExecute.call(this, input)
      state.batchAt = performance.now()
      if (state.next === 0) {
        state.outcome = 'native'
        void retire(input.agent)
        return originalExecute.call(this, input)
      }
      const matches = input.toolSet === state.toolSet && tools.selectExecutor(input.agent) === state.executor
        && state.calls.slice(0, state.next).every((entry, index) => {
          const block = input.calls[index]
          return block?.id === entry.block.id && block.name === entry.block.name
            && block.arguments === entry.block.arguments
        })
        && new Set(input.calls.map(block => block.id)).size === input.calls.length
      if (!matches || state.abandoned) {
        state.outcome = 'mismatch'
        await retire(input.agent)
        throw new Error('streaming-tool-execution: committed batch cannot claim speculative calls')
      }
      state.claiming = true
      state.claimSignal = AbortSignal.any([input.signal, state.controller.signal])
      const onAbort = () => abandon(state)
      input.signal.addEventListener('abort', onAbort, { once: true })
      if (input.signal.aborted) onAbort()
      try {
        const batch = await originalExecute.call(this, { ...input, signal: state.claimSignal })
        state.outcome = state.claimed === state.next ? 'claimed' : 'partial'
        return batch
      }
      finally {
        input.signal.removeEventListener('abort', onAbort)
        // Unclaimed calls (e.g. cancellation skips) must drain before batch return.
        await retire(input.agent)
      }
    }
    const work = run()
    batches.add(work)
    void work.then(() => batches.delete(work), () => batches.delete(work))
    return work
  }

  const onRequest = async (payload, next) => {
    const { agent, turn, step, signal } = payload
    if (!agent) return next()
    if (steps.has(agent) || draining.has(agent)) await retire(agent)
    if (disposed || signal.aborted) return next()
    const admission = admissions.get(agent)
    if (!admission || admission.signal !== signal) return next()
    const executor = tools.selectExecutor(agent)
    const controller = new AbortController()
    const state = { agent, turn, step, signal, executor, controller, toolSet: admission.toolSet,
      execSignal: AbortSignal.any([signal, controller.signal]), calls: [], byId: new Map(),
      inFlight: new Set(), openTools: new Set(), ready: 0, next: 0, claimed: 0, claiming: false, abandoned: false, blocked: false, pumping: undefined }
    state.onAbort = () => abandon(state)
    signal.addEventListener('abort', state.onAbort, { once: true })
    steps.set(agent, state)
    try { return await next() }
    catch (error) { await retire(agent); throw error }
  }

  const onFrame = ({ agent, frame }) => {
    const state = steps.get(agent)
    if (!state || state.abandoned || disposed) return
    if (frame.type === 'start') {
      if (frame.turn === state.turn && frame.step === state.step) state.attemptId = frame.attemptId
      return
    }
    if (state.attemptId === undefined || frame.attemptId !== state.attemptId) return
    if (frame.type === 'end') {
      if (frame.outcome.kind === 'abandoned' || frame.outcome.eventType === 'assistant/attempt') void retire(agent)
      return
    }
    if (frame.type !== 'chunk') return
    const chunk = frame.chunk
    if (chunk.type === 'finish' && ['max-tokens', 'error', 'aborted'].includes(chunk.reason?.kind)) {
      void retire(agent)
      return
    }
    if (state.claiming || state.blocked) return
    if ((chunk.type === 'block-start' && chunk.blockType === 'tool-call') || chunk.type === 'tool-call-delta') {
      state.openTools.add(chunk.index)
    }
    // Tail-only adapters flush block-end, usage and finish together. Look for
    // actual progress in a subsequent block before investing in early work.
    while (state.ready < state.calls.length && continuesBeyond(chunk, state.calls[state.ready].index)) {
      state.ready++
    }
    if (state.ready > state.next) pump(state)
    if (chunk.type !== 'block-end' || chunk.block?.type !== 'tool-call') return
    state.openTools.delete(chunk.index)
    const block = chunk.block
    if (state.byId.has(block.id)) return
    const args = objectArguments(block.arguments)
    // Preserve native model order when an adapter interleaves tool blocks.
    if (!block.id || !block.name || args === undefined || [...state.openTools].some(index => index < chunk.index)
      || state.calls.at(-1)?.index >= chunk.index) {
      state.blocked = true
      return
    }
    const entry = { index: chunk.index, block: { ...block }, started: false, served: false,
      input: { callId: block.id, name: block.name, arguments: args,
        agent, toolSet: state.toolSet, signal: state.execSignal } }
    state.calls.push(entry)
    state.byId.set(block.id, entry)
  }

  tools.resolve = resolve
  tools.execute = execute
  ctx.on('llm/stream', async function* (options, next) {
    const state = [...steps.values()].find(value => value.agent.id === options.sessionId
      && value.signal === options.signal)
    let completed = false
    try {
      yield* next()
      completed = true
    } finally {
      // An aborted/error stream otherwise reaches the loop's idle notification
      // synchronously. Join cooperative tool cleanup at the stream boundary.
      if (state && (!completed || state.abandoned || state.signal.aborted)) {
        if (steps.get(state.agent) === state) await retire(state.agent)
        else await drain(state)
      }
    }
  })
  ctx.on('agent/request', onRequest)
  ctx.on('agent/assistant-stream', onFrame)
  ctx.on('agent/turn-stopping', ({ agent }) => retire(agent))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') void retire(agent) })
  ctx.on('agent/disposed', ({ agent }) => { void retire(agent); admissions.delete(agent) })
  ctx.effect(() => async () => {
    disposed = true
    for (const [agent, state] of [...steps]) {
      // Restoring native execution discards unclaimed outcomes. Cancel just the
      // affected turn before restoring, so its committed batch cannot replay them.
      if (!state.claiming && state.calls.some(entry => entry.started)) {
        agent.cancel({ kind: 'hook', reason: 'streaming tool executor unloaded before batch commit' })
      }
      void retire(agent)
    }
    await Promise.allSettled([...batches, ...draining.values()])
    // Cordis returns context-bound method proxies, so compare raw descriptors.
    for (const [key, wrapper, descriptor] of [
      ['resolve', resolve, resolveDescriptor], ['execute', execute, executeDescriptor],
    ]) {
      if (Object.getOwnPropertyDescriptor(tools, key)?.value !== wrapper) continue
      if (descriptor) Object.defineProperty(tools, key, descriptor)
      else delete tools[key]
    }
    for (const record of pipelines.values()) {
      if (record.pipeline.prepare === record.prepare) record.pipeline.prepare = record.originalPrepare
      if (record.pipeline.dispatch === record.dispatch) record.pipeline.dispatch = record.originalDispatch
    }
    if (tools[OWNER] === owner) delete tools[OWNER]
  })
}
