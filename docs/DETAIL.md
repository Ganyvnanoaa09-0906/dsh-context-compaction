# 上下文分段压缩

## 它解决什么问题

DSH 内置的压缩后端（`@deepseek-ai/dsh-compaction-basic`）用一个模型请求把「较早的一段历史」压成一份检查点。这个请求会把被压缩的那段历史**原样重放**一遍（为了复用 KV 缓存）。于是当历史本身已经超过模型窗口时，压缩请求自己也超窗——压缩永远失败，会话再也回不到窗口以内。

真实例子（本插件就是为它写的那个会话）：历史约 172 万 token，模型窗口 1,048,576，路由请求还预留了 256,000 输出。内置压缩每次都以
`This model's maximum context length is 1048576 tokens. However, you requested 1792524 tokens`
失败，11 次全部无效——不是压缩逻辑坏了，而是它唯一的那个请求注定发不出去。

这个插件把压缩后端的 `summarize()` 钩子换成一个有界的实现：

1. **放得下就用原来的单发方式**：被压缩片段加上输出预留仍在窗口内时，只发一个请求，行为和出厂压缩一致（含缓存复用）。
2. **放不下就分段（map-reduce）**：把片段投影成纯文本 → 按窗口大小切块 → 逐块摘要（有并发上限）→ 逐层合并 → 最后按模板生成一份检查点。

压缩事务本身（`compaction/start` / `compaction/summary` / `compaction/end`、保留尾巴、缩小校验、token 计费）完全没有改动；这里只是换掉了「怎么写摘要」。所以摘要失败时，会话保持原样，不会丢历史。

## 用法

装好后立即生效，不需要重启：

- 自动压缩照旧在每次模型请求前按 token 压力触发，只是这次能成功；
- 也可以在会话里输入 `/compact` 手动触发一次（空闲时）；
- 下一次在该会话里发消息时，就会先压缩、再请求。

被压掉的旧历史会变成一条带 `<compacted-summary>` 的检查点消息，最近的一段历史仍然逐字保留。

## 配置

```yaml
- id: context-compaction
  name: '@local/context-compaction'
  config:
    enabled: true
    defaultStyle: engineering      # engineering | narrative
    defaultLanguage: auto          # auto | zh | en
    maxChunkTokens: 120000         # 每块送入模型的目标 token 上限
    chunkConcurrency: 3            # 同时跑几块
    mapOutputTokens: 1600          # 每块摘要的输出上限
    finalOutputTokens: 8000        # 最终检查点的输出上限
    safetyMarginTokens: 4096       # 窗口安全余量
    singleShotRatio: 0.75          # 片段估算 ≤ 该比例时走单发
    diagnostics: true
    selfTest: false                # 装好后跑一次真实的小样本自检（见下）
    selfTestScaleTokens: 0         # >0 时把自检样本放大到约这么多 token，用生产分块预算跑
    sessions:                      # 按会话覆盖模板
      - id: <your-session-id>
        style: narrative
        language: zh
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `defaultStyle` | `engineering` | 未列出的会话用哪种检查点模板。`engineering` 与出厂检查点逐字一致；`narrative` 是剧情纪要。 |
| `defaultLanguage` | `auto` | 提示词语言；`narrative` 模板本身要求「用原对话的语言书写」。 |
| `sessions` | `[]` | 按会话 id 覆盖 `style` / `language`。 |
| `maxChunkTokens` | `120000` | 单块目标 token 上限；实际还会再乘窗口余量系数，取更小者。 |
| `chunkConcurrency` | `3` | 分段并发数。调低更稳、更慢；调高更快、更容易触发提供方限流。 |
| `mapOutputTokens` | `1600` | 每段中间记录的输出上限（最终检查点之前）。中间阶段被截断只记一条日志，不会中断压缩；最终检查点被截断时保留已经写好的正文、并用双倍上限重试一次，只有近乎空白的纪要才会失败。 |
| `finalOutputTokens` | `8000` | 最终检查点的输出上限；被截断时保留已写正文并再用双倍上限重试一次，不整次失败。 |
| `safetyMarginTokens` | `4096` | 计算预算时先从窗口里扣掉的余量。 |
| `singleShotRatio` | `0.75` | 片段估算不超过「可用窗口 × 该比例」时只发一个请求。 |
| `diagnostics` | `true` | 写诊断日志（见下）。 |
| `selfTest` | `false` | 激活时用三段固定的小文本跑一次真实的 map-reduce 摘要，只写日志、不碰任何会话历史。用于确认「钩子 → 模型 → 检查点」整条链路在当前账号下可用。 |
| `selfTestScaleTokens` | `0` | 大于 0 时，自检样本按约这么多估算 token 复制、并用生产分块预算（`maxChunkTokens`）跑，等价于一次「生产尺寸」演练，同样不写会话。 |

## 两种模板

- **engineering**：与出厂检查点逐字相同（Primary Request / Files and Code / Errors and Fixes…）。
- **narrative**：当前局面、人物、核心设定、剧情时间线、伏笔与待兑现、文风约定（重要的放前面，万一被截断也不丢现场）。用于中文叙事、角色扮演这类长会话——出厂模板会把故事压成工程清单。

## 诊断日志

`~/.dsh/logs/context-compaction.jsonl`（`$DSH_HOME/logs/`，没有设置时用 `%USERPROFILE%\.dsh\logs\`），每行一个事件：

- `plugin-loaded` / `engine-patched`：插件装上了、哪个会话的压缩后端被接管（含使用的模板）；
- `single-shot` / `map-reduce` / `plan`：这次走哪条路、估算 token、窗口、预算、分块数；
- `chunk` / `merge` / `done`：每块的进度、合并轮次、最终摘要大小与耗时；
- `retry`：模型把输出预算全用在思考上导致正文为空/被截断，用更低的推理档与双倍上限重试一次；
- `self-test-start` / `self-test-ok` / `self-test-failed`：自检结果（`self-test-ok` 会带上检查点开头 240 字）；
- `fallback` / `error`：为什么退回出厂实现，或者失败原因。

## 限制

- **接管方式**：插件实例级覆盖压缩后端的 `summarize()`（出厂文档指定的唯一扩展点）。压缩后端换名字或改掉这个钩子时，插件会记 `engine-shape-mismatch` 并让压缩保持出厂行为，不会破坏会话。
- **不能压缩的部分**：系统提示、工具定义、会话前缀，以及单个不可分割的节点（比如一个巨大的工具调用）。溢出恢复也修不了这些。
- **成本**：一次救援要把整段被压历史送进模型（分段只是把请求切开，总输入不变）。一次 170 万 token 的历史大约是 11 个 12 万 token 的请求。压缩期间会话不可用，请等它跑完。
- **走单发时仍然只发一个请求**：这时如果提供方仍报超窗，插件不会自动改走分段——它按估算判断；实际 token 与估算偏差很大时可能误判。
- **`/compact` 仍然要求在空闲时触发**：这是出厂命令的约束，不是插件的。
- 压缩期间如果历史被改变（工具调用、注入的上下文），出厂事务会因为「选中片段变了」而放弃本次压缩，历史保持原样。

## 卸载 / 回滚

在「插件」里禁用或移除本 bundle，压缩立刻回到出厂实现；已经写入的检查点不会回滚（它是普通会话历史）。
