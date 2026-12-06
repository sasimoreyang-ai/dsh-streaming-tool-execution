# DSH streaming tool execution

[中文说明与 AgentBench 验证步骤](./README.zh.md)

A standard DSH profile bundle for **DeepSeek Harness 0.2.2-rc.1** and Node.js 22+. It starts an admitted parallel-safe tool after its call block closes and model output continues in a later block. This overlaps tool execution with remaining decode. Adapters that close tool calls only at stream end use native batching.

```sh
npm pack
dsh plugin --profile web add ./mindagent-dsh-streaming-tool-execution-0.2.2-rc.1.1.tgz
dsh --profile web --dump-config
```

The shipped allowlist is empty. Add a profile override for tools safe to start before the turn commits. This example uses DSH's stock filesystem read tool:

```yaml
- id: streaming-tool-execution
  config:
    streamingToolExecution: true
    speculativeTools: [read]
    maxSpeculativeCalls: 2
    trace: true
```

Reload the profile after editing. The process-wide limit applies to speculative calls from this plugin instance, alongside DSH's per-batch limit. An exclusive or ineligible call stops speculation for the remaining calls in that step. The native executor handles admission, approvals, and ordered result settlement. If the committed batch cannot claim a call that already started, the step fails without replaying that body. Cleanup waits for cancellation, so allowlist only read-only or otherwise discard-safe tools that respond to abort.

`trace` (off by default) logs attempted/claimed counts and the time from first speculative scheduling to native batch start. Confirm net benefit with paired end-to-end measurements and unchanged success rate.

```sh
npm ci --ignore-scripts
npm run check
npm run check:install -- /absolute/path/to/@deepseek-ai/dsh/lib/bin.js
node bench/v2.mjs long-short --repeats 5 --out bench/out/review-overlap
node bench/v2.mjs control --repeats 5 --out bench/out/review-control
```

These local benchmarks run the real agent loop and native executor with scripted timing. The possible gain depends on earlier block closure and whether the started tool is on the critical path. See [NOTICE](./NOTICE) for provenance.
