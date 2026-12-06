# DSH 流式工具执行

适配 **DSH 0.2.2-rc.1**、Node.js 22 或更新版本。通过标准 profile bundle 安装。插件复用 DSH 的 NativeToolExecutor，不要求修改宿主源码或安装第二份依赖。

插件收到完整的工具调用块并看到后续块继续生成内容后，才开始已许可工具的原生执行流程。工具执行可与剩余解码重叠。OpenAI Chat 路径若在流末尾统一关闭工具块，这些调用会正常走 DSH 的批处理。

## 安装与配置

在源码目录打包，随后把 tarball 安装到目标 profile：

```sh
npm pack
dsh plugin --profile web add ./mindagent-dsh-streaming-tool-execution-0.2.2-rc.1.1.tgz
dsh --profile web --dump-config
```

也可以从 DSH Web 插件页安装 tarball。安装后默认提前执行名单为空，宿主仍按原样运行。要参与加速，在该 profile 的 `cordis.patch.yml` 顶层 YAML 数组加入下列条目，再重新加载 profile。首次编辑时若文件内容是 `[]`，用下列数组替换它：

```yaml
- id: streaming-tool-execution
  config:
    streamingToolExecution: true
    speculativeTools: [read]
    maxSpeculativeCalls: 2
    trace: true
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `streamingToolExecution` | bundle 为 `true` | 设为 `false` 后完全交给 DSH，改动后重载 profile。 |
| `speculativeTools` | `[]` | 使用实际注册的工具名。例子中的 `read` 指 DSH 自带的文件读取工具。请确认自己的 profile 没有把这个名字替换成别的实现。 |
| `maxSpeculativeCalls` | `2` | 单个插件实例跨会话的提前执行上限，同时受宿主的单批并发限制。达到全局限额时，剩余调用等原生批次。 |
| `trace` | `false` | 记录尝试 ID、提前尝试数、原生认领数、首个提前调度距批次开始的毫秒数及结果。不记录工具参数。 |

只加入允许在消息提交前运行、可丢弃结果且响应取消的工具。工具本身仍须被 DSH 准入并声明可并行。遇到独占、未授权提前执行的工具或不确定的块顺序时，后续调用交给原生批次。审批、工具体和结果处理仍走 DSH 原生逻辑，已认领结果按原有顺序提交。终止或取消时会等待已启动工具清理，因此不响应取消的工具仍可能延迟退出。已开始的调用如果无法匹配最终批次，本轮报错，不会把已启动工具重跑一遍。

## 验证收益

```sh
npm ci --ignore-scripts
npm run check
npm run check:install -- /absolute/path/to/@deepseek-ai/dsh/lib/bin.js
node bench/v2.mjs long-short --repeats 5 --out bench/out/review-overlap
node bench/v2.mjs control --repeats 5 --out bench/out/review-control
```

本地基准使用真实 AgentLoop 与 NativeToolExecutor，模型流和工具耗时可控。长短工具对照检查长调用提前后，整轮 p50 是否下降，以及工具是否各执行一次。控制组检查纯文本、独占工具和尾部闭合场景。原始逐轮数据写入 `samples-v2.jsonl`，汇总写入 `plan-v2.json`。

真实 AgentBench 请固定宿主、镜像、模型、适配器、工具策略和并发。基线关闭插件，实验组按上面的名单启用。同一题交错运行两组，保留输出质量和成功率，再比较端到端 p50/p90、每题模型调用数、token、工具调用与重试次数。对齐同一轮的 `streaming-tool-execution/step` 日志与工具日志，检查 `claimed === started`、提前的调用是否位于关键路径，以及丢弃或不匹配次数。日志里的 `advanceMs` 是调度提前量，需要用任务耗时确认净收益。如果大部分轮次的 `started` 是 0，检查适配器是否只在流末尾发 `block-end`。具备可靠的逐工具结束事件并且之后仍有解码时，才有可重叠的时间。

来源及宿主兼容细节见 [NOTICE](./NOTICE)。
