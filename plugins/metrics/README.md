# dsh 监控流水插件 metrics

给 dsh 容器记一份**监控流水**，并提供查询接口和页面。用来做三件事：排查问题（慢在哪、错在哪、是谁）、数据报告（谁用了多少）、告警（数据已备好，告警本身还没做）。

**和 dsh 自己的日志怎么分工**：dsh 的会话日志已经把「说了什么、调了什么、返回了什么」记全了（工作台的运行轨迹读的就是它）。本插件**不复制它**，只做：

| | 做法 |
| --- | --- |
| 会话日志里能统计的小字段（时间、模型、用量、耗时、工具名、结束原因、报错原文的开头 300 字符） | 提出来，每发生一次记一行，才能跨会话按时间、按人、按报错查 |
| 正文（提问、回答、思考、工具参数和返回、提示词） | **不记**。每行带「会话号 + 事件序号」，拿着它回会话日志取 |
| dsh 没记的（用户、入口、工作台账号、进程负载；**不经过会话日志的模型请求**） | 只有这里有 |

插件只观察，不改 dsh 的行为；自己出错只写 stderr（`metrics:` 开头的行），不影响 dsh。唯一「站在路上」的地方是模型请求：为了数全每一次请求，它包住 dsh 的 `llm/stream`，**把每一片原样转交**，只在旁边读用量帧和结束帧。

### 站在路上的那段代码

转交的代码单独放在 `lib/passthrough.js`（三十来行）。它和插件其余部分不一样：其余部分出错只是少记几行，**它出错影响的是所有人的回答**。所以：

- **不轻易改**。它只做一件事：把每一片原样交给下游，旁边叫一声回调。要加的统计逻辑写在回调里（`lib/index.js` 的 `observe`），回调抛错不影响流。
- **真要改，先有题目再动手，改完下面两套必须全过**，并在提交说明里写明动了这个文件：
  - `node --test plugins/metrics/tests/passthrough.test.mjs`：逐片是同一个对象、顺序不乱、不攒不丢、上游报错原样抛出、下游中途不要了上游被关掉且只关一次、回调自己出错流不受影响。
  - `tests/e2e/metrics.mjs` 第 6c、6d 节：真实 dsh 上回答内容原样到达、回答到一半能叫停、停止后同一会话能接着问、别的插件嵌套发请求时照常。
- **装到线上之后**：先真的提问一次、叫停一次，再跑项目自己的回归。回退就是换回上一个版本。

| 文件 | 说明 |
| --- | --- |
| `lib/index.js` | 插件主体：监听会话事件、写盘、补漏、进程采样、查询接口 |
| `lib/util.js` | 纯函数：从会话事件提取流水的状态机、用量拆分、报错分类、汇总 |
| `lib/page.html` | 页面（单文件，不引外部库） |
| `tests/` | `node --test plugins/metrics/tests/`；目标域题目在仓库 `tests/e2e/metrics.mjs` |

## 流水在哪、长什么样

`<dir>/metrics-<类别>-YYYYMMDD.jsonl`，每行一条 JSON，**文件按 UTC+8 的日期切分**。行在内存里攒 `flushMs`（默认 1 秒）一起追加；正常停止时同步写完。

每行都有：`ts` / `t`（**会话事件自带的时间**，ISO 和毫秒）、`pod`（实例名）、`sid`（会话号）、`seq`（产生这一行的会话事件序号）、`user`、`cwd`（工作区）、`preset`、`fmt`（会话格式版本）；补记的行带 `backfill: true`。

| 类别 | 一行是什么 | 主要字段 |
| --- | --- | --- |
| `llm` | **每一次模型请求**，不管是谁发的：agent 循环、起标题、压缩、业务插件自己发的（分类、改写等） | `provider`、`model`、`purpose`（发起方标的用途，agent 循环不标）、`sid`（发起方带了会话号才有）、`ok`、`stop`、用量、`firstMs`、`ms`；失败时 `errClass`、`err`、`status`；`nested`（在另一次请求的处理过程中发起的）、`sidFromOuter`（自己没带会话号，沿用了外层的）、`relay`（这一行只是把内层请求的结果转交出去，自己没有发请求）。这类行**没有 `seq`**：它不对应会话事件 |
| `call` | 会话日志里的一次模型调用（agent 循环发的），失败和被重试的也各一行 | `turn`、`step`、`ok`、`attempt`（第几次尝试）、`provider`、`model`、`responseId`、`stop`、用量（见下）、`firstMs`（首字）、`ms`（整次）、`entry`、`account`；失败时 `errClass`、`err`、`status`、`code`、`requestId` |
| `tool` | 一次工具调用 | `name`、`callId`、`callSeq`（调用事件的序号，`seq` 是返回事件的）、`ms`、`isError`、`err`、`argBytes`、`resBytes`；到这一轮结束还没返回的带 `lost: true` |
| `turn` | 一轮回答 | `turn`、`seq0`（开始事件）、`qSeq`（提问事件）、`entry`、`account`、`ms`、`steps`、`calls`、`failedCalls`、`tools`、`toolErrors`、用量合计、`maxIn`（单次调用的最大输入）、`reason`（`completed` / `error` / `aborted` / `max-tokens`）、`errClass`、`err` |
| `proc` | 每 `procIntervalMs` 一次进程采样 | `cpu`（核）、`elu`、`eldP50` / `eldP99` / `eldMax`（事件循环延迟，毫秒）、`heap` / `rss` / `mem` / `memMax`（MB）、`memPct`、`throttled`、`sessions`（内存里的会话）、`running`（正在回答的会话）、`rows` / `dropped`（本插件写了多少行、写盘失败丢了多少行） |
| `event` | 其他事件 | `type`：`session/created`、`session/disposed`、`title/llm-request`、`compaction/start` / `end`、`model/selection`、`agent-preset/selected`，以及插件自己的 `metrics/start` / `stop` / `backfill` / `pruned` |

**用量分开记**，不合成一个「输入」：

| 字段 | 含义 |
| --- | --- |
| `in` | 直接输入：没命中缓存的输入（dsh 用量里的 `inputTokens`） |
| `cache` | 缓存命中的输入（`cacheReadTokens`） |
| `cacheWrite` | 写入缓存的输入（`cacheWriteTokens`） |
| `out` / `reasoning` | 输出 / 其中的思考部分 |
| `total` | 供应商返回的合计，原样记 |
| `diff` | 核对差 = `total` −（`in` + `cache` + `cacheWrite` + `out`）。不为 0 说明这个供应商的口径和这里理解的不一样 |

供应商没返回的字段记 `null`，不记 0。

**`llm` 和 `call` 的关系**：agent 循环发的请求两边都有（`llm` 是请求那一层看到的，`call` 是会话日志里记下的，带序号，能回到正文）。汇总时两边一一配对——同一会话、结束时间相差 2 秒内、成败相同、总量相同、`llm` 行没标用途——配不上的 `llm` 行算「会话日志之外的请求」，另列，不和会话里的混在一起。全部模型请求的总数和 token 以 `llm` 为准。

**嵌套的请求**：插件可以在处理 `llm/stream` 时自己再发一次请求（先分类再回答），甚至不放行原请求、直接把内层的结果当回答交出去。后一种情况下外层和内层都会被这里看到，但供应商只收到一次。插件把内层那行标 `nested`，外层那行标 `relay`（判断依据：外层交出的用量帧就是内层的那一帧，或者四个用量数完全相同）；汇总不把 `relay` 行算作一次请求（`requests.relayed` 是这类行数）。内层没带会话号时沿用外层的，所以能记到人头上。

**报错分类**（`errClass`）：`arrears` 欠费、`rate_limit` 限流、`context` 上下文超长、`auth` 鉴权、`blocked` 被拦截、`timeout` 超时、`network` 网络、`server` 服务端、`incomplete` 调用中断、`other`。按报错原文和状态码判断，规则在 `lib/util.js` 的 `classifyError`。

**记到谁**：

- `user`：工作目录里 `/users/` 后面那一段（`client-api` 给每个用户建的目录）；不是这种目录的记 `null`，看 `cwd`。
- `entry`：`api`（经 `client-api` 进来）或 `workbench`（工作台里提问）。按提问事件里有没有工作台的请求号判断。
- `account`：工作台里是谁提的问。取法是**按时间配对**：登录代理转来的提问请求（带信任头和账号）和随后 `accountMatchMs` 内出现的提问事件对上。同一时间窗里有两个不同账号在提问时配不出来，记 `null` 并带 `accountAmbiguous: true`。

## 怎么回到会话日志

流水每一行的 `sid` + `seq` 就是会话日志里那个事件的主键（会话存 PostgreSQL 时是 `session_events` 表的 `session_id` + `seq`）。`turn` 行的 `qSeq` 指向提问，`tool` 行的 `callSeq` 指向调用参数、`seq` 指向返回内容，`call` 行的 `responseId` 是供应商那边的响应号。

页面和接口按这个键现取正文（`/api/event`），**只取得到当前在内存里的会话**；空闲被释放或已删除的会话，到工作台打开它的运行轨迹看，或者直接查会话库。

## 不漏：从会话日志补

会话日志是先落盘的，所以流水可以拿它补：

- `metrics-cursor.json` 记每个会话处理到第几号事件。
- 插件第一次见到一个会话的事件时，把「上次处理到的序号」之后、当前事件之前的事件从会话日志读出来补记（带 `backfill: true`），并写一条 `metrics/backfill`。进程崩溃丢的最后一秒、插件装上之前就有的历史会话，都在这个会话**下次有动静时**补回。
- **补不回的**：dsh 没记的那部分（进程采样；补记的行没有 `account`）；以及此后再也没人打开的会话（没有触发点）。
- 进度文件丢了会整段重补，同一个（`sid`, `seq`）会出现两行；汇总时按这个键去重。

## 接口和页面

挂在 `route`（默认 `/ops-monitor`）下，**按 dsh 的默认规则要登录**（装了 `proxy-auth` 就是经登录代理进来的账号）；没登录 401。只有 GET。时间参数是毫秒，默认最近 1 小时，最长 92 天。

| 路径 | 返回 |
| --- | --- |
| `/` | 页面：性能（谁在用、数字卡、曲线、模型、工具）、功能（报错分类、失败的回答和调用、工具报错）、按会话查 |
| `/api/summary?from=&to=&bucket=` | 汇总：`total`（会话日志里的）、`requests`（全部模型请求，和其中会话日志之外的）、`outside`（会话之外的请求按用途）、`callers`（按用户 × 入口 × 账号 × 工作区，token 分开；会话之外的请求另两列）、`models`、`tools`、`errors`、`series`（时间序列）、`failures`、`latestProc` |
| `/api/rows?kind=&from=&to=&sid=&user=&limit=` | 原始流水行，做报表、对账用 |
| `/api/event?sid=&seq=` | 会话日志里的那个事件（正文） |

汇总是**请求时从流水现算**的，没有另存一份；流水是唯一的数据。

## 配置

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `dir` | `$DSH_HOME/logs` | 流水目录 |
| `route` | `/ops-monitor` | 接口和页面的路径前缀 |
| `flushMs` | 1000 | 攒多久写一次盘 |
| `procIntervalMs` | 10000 | 进程采样间隔 |
| `retentionDays` | 0 | 流水留多少天，0 不清理 |
| `longInputTokens` | 50000 | 单次调用的输入超过它，这个会话在页面上标成长会话 |
| `userDirMarker` | `users` | 工作目录里哪一段后面是用户 |
| `promptPath` | `/api/session/prompt` | 工作台提问请求的路径 |
| `accountMatchMs` | 5000 | 提问请求和提问事件配对的时间窗 |
| `proxyKeyEnv` | `DSH_SERVE_PROXY_KEY` | 校验登录代理信任头用的环境变量 |

## 已知限制

- **会话日志之外的请求只在装了本插件之后才有记录**：起标题、压缩、业务插件自己发的模型请求不进会话日志，补漏补不回来；装插件之前的这部分用量无从得知。
- `llm` 行归到人靠发起方带的会话号；业务插件发请求时没带会话号的，这一行没有用户（汇总里「没带会话号」一列）。
- `relay` 的第二个判断依据（四个用量数完全相同）有误判的可能：内外两次都是真请求、用量又恰好一模一样时，外层会被少算一次。
- `llm` 行按请求那一层记：dsh 内部重试时是每次尝试一行还是整个请求一行，取决于重试逻辑在这一层的里面还是外面，**没有核实**。
- 多实例：每个实例写自己的目录，页面一次只看一个实例。前面的登录代理配了实例清单（`/_instances`）时，页面顶部有「实例」下拉框可以切换（0.3.0 起）；实例停着时看不了它的页面，流水文件还在。
- 正文只取得到内存里的会话（见上）。
- 汇总现算：时间范围很长、流水很大时会慢，未测过上限。
- 高并发下的开销未测：每个会话事件经过一次监听函数，只把事件挂到该会话的处理队列上。
- 依赖会话事件的字段名（`assistant/message` 的 `usage` 和 `stream`、`turn/end` 的 `reason` 等）。升级 dsh 后先跑 `tests/e2e/metrics.mjs`，字段变了题目会红。

## 安装、更新、卸载

和其他服务化插件一样按提交号安装（见 `deploy/README.md`「插件」），装或换版本后重启 dsh。卸载：`dsh plugin --profile web remove @dsh-serve/dsh-plugin-metrics` 再重启；流水文件留在数据目录，不会被删。
