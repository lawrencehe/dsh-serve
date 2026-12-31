# @dsh-serve/dsh-plugin-client-api

**接入层**插件：面向客户端的接口——对话（流式 / 非流式）、会话与消息、反馈、组件事件，按用户隔离会话并注入请求上下文。报文格式沿用 Dify Service API：Java 网关的 `/proxy/**` 是字节级透传（去掉前缀后拼到
`DIFY_BASE_URL`，注入 `Authorization`、`user`、`inputs`），把 `DIFY_BASE_URL` 指到装了本插件的 dsh，
**网关和前端不改代码**就能接 dsh。

新会话挂配置项 `agentPreset` 指定的入口 preset（业务方的入口插件声明；默认留空、不挂），所以网关进来的请求面对的就是那个 agent，
和在 dsh 网页端选同一个 agent 用的是同一套能力。

## 接口

| 接口 | 说明 |
| --- | --- |
| `POST /v1/chat-messages` | `response_mode` 为 `streaming`（标准 SSE：逐字 `message` 帧、组件事件帧、`message_end`，见下文「流式组件事件」）或 `blocking`。`conversation_id` 为空新建会话，否则续聊；它就是 dsh 的会话 id |
| `POST /v1/chat-messages/:task_id/stop` | 取消这一轮，之后不再下发 `message` 帧，以 `message_end` 结束 |
| `GET /v1/conversations` | 按 `user` 过滤，按更新时间倒序，`last_id` 翻页 |
| `POST /v1/conversations/:id/name`、`DELETE /v1/conversations/:id` | 改名、删除 |
| `GET /v1/messages` | 正序，`first_id` 向前翻页 |
| `POST /v1/messages/:id/feedbacks` | `like` / `dislike` / `null` |
| `GET /v1/parameters`、`GET /v1/info` | 静态值 |

- 鉴权：`Authorization: Bearer <key>`，key 的值等于凭据 `DSH_SERVE_CLIENT_API_KEY`（网关的 `DIFY_API_KEY` 配成同一个值）。路由用 dsh 的 `auth: 'anonymous'`，不走 dsh 自己的登录。
- 会话归属：按网关注入的 `user` 隔离，别人的会话一律按「不存在」返回 404。每个用户另有自己的工作区，见下文「用户工作区与会话文件」。
- 网关注入的 `inputs` 里 `contextKeys` 列出的字段（`scene`、`channel`、`user_id`、`role_id`、`reference_time` 等），拼成一段「请求上下文」放在会话第一条消息前给模型看。
- `turnKeys` 列出的字段（默认 `interaction`）**每一轮**都放进这段「请求上下文」，见下文「每轮字段」。
- 错误体与 Dify 相同：`{code, message, status}`。

## 安装

服务化插件里它排在 `session-postgres`、`attachment-oss` 之后；业务的入口插件要先于它装好（运行时要用入口 preset）：

```bash
dsh plugin --profile <profile> add "git+ssh://git@github.com/<账号>/dsh-serve.git#<提交号>&path:/plugins/client-api"
```

要求 profile 里有 `@deepseek-ai/dsh-host-webserver`（`web` profile 自带）。接口 key 放 dsh 凭据文件
`$DSH_HOME/.credentials.yaml` 的 `refs.DSH_SERVE_CLIENT_API_KEY`，或同名环境变量（没有凭据服务的组合只读环境变量）。

> **面向网关的实例不要用带终端、shell 的 `web` profile 直接对外**：dsh 的 web 界面没有多用户隔离。建议用只含必要插件的 profile，
> HTTP 服务只绑 `127.0.0.1`，和网关放在同一个 Pod 里（sidecar），由网关负责用户鉴权。部署清单由部署方维护，不在本仓库。

## 组件事件

组件有两个来源，校验规则和下发格式完全相同，可以混用：

1. **业务插件直接发（0.4.0 起，推荐）**：组件不进模型正文，也不用拼 JSON 文本。

   ```ts
   ctx.emit('dsh-serve/component', {
     sessionId: exec.agent.id,   // 工具里；在 llm/stream 监听里用 options.sessionId
     scene: 'ask', type: 'table', data: { format: 'markdown', content: '| 项目 | … |' },
   })
   ```

2. **兜底转换**：还没迁移的插件在回答里输出的 `<COMPONENT>{"scene":"…","type":"…","data":{…}}</COMPONENT>`。全部插件迁完前一直保留。

直接发时注意：

- **同一个组件只用一种方式**，两种都发会下发两次，这里不去重。
- **位置就是发出的时刻**：要排在某段正文前面，就在 `yield` 那段正文之前发。正文正好停在半个标签或没闭合的 `<COMPONENT>` 里时，等它收完再下发。
- **模型看不到直接发的组件**：下一轮要用到的内容（如让用户选的选项），在正文或工具结果里留一句。
- `sessionId` 必须是网关请求所在的会话，子 agent 的会话不会转发。没有网关请求在等时（如在 dsh 网页端聊天）没人接收，等于空操作。
- 要求实例上的 client-api 不低于 0.4.0，否则组件会丢：**先升 client-api，再装迁移后的业务插件**。

对客户端来说，组件**不再夹在正文里**：
streaming 时拆成独立的标准 SSE 事件下发，blocking 返回和历史消息里 `answer` 只含正文、另带按顺序的 `events`。Dify 的流式接口不能自定义事件，才有了把组件塞进正文的做法；dsh 没有这个限制，这里改回标准做法。

每一帧都有 `event:` 行，`data` 的 JSON 里也保留同名 `event` 字段和 Dify 的标识字段（只读 `data:` 行、从 JSON 取事件名的解析器照样能用）：

```text
event: message
data: {"event":"message","task_id":"…","message_id":"…","id":"…","conversation_id":"…","created_at":1765700000,"answer":"明细见下表："}

event: table
data: {"event":"table","task_id":"…","message_id":"…","id":"…","conversation_id":"…","created_at":1765700000,"scene":"ask","data":{"format":"markdown","content":"| 项目 | … |"}}

event: message_end
data: {"event":"message_end", …}
```

| 项 | 规则 |
| --- | --- |
| 事件名 | 组件的 `type` 原样使用（`table`、`echarts`、`slot`、`suggestion`、`navigation`、`card`、`image`、`source`、`video`、`step`、`voice`、`gantt`、`ask`、`language_switch`、`color_switch` 等），不新造类型；同一个 `type` 在不同 `scene` 下靠 `scene` 区分 |
| `scene`、`data` | 原样搬到帧的顶层；原组件没有 `data` 时为 `{}`，没有 `scene` 时不带 |
| 顺序 | 与 `<COMPONENT>` 原来在正文里的位置、或直接发出的时刻一致；组件前后的空行原样留在相邻的 `message` 里 |
| 完整性 | 一个组件就是一帧，JSON 完整，不用跨帧拼接 |
| 坏组件 | JSON 解析失败、`type` 不合法（只允许小写字母、数字、下划线，字母开头）、与 Dify 事件名冲突（`message`、`message_end`、`error`、`ping` 等，见 `RESERVED_EVENTS`）的不下发，记告警日志；一轮结束时没闭合的组件同样丢弃 |
| 渠道 | 所有渠道都是事件格式。配置 `legacyComponentChannels` 里列出的渠道（默认空）回到旧格式：流式、blocking、历史都是带 `<COMPONENT>` 的原文、无 `events`，只用于客户端来不及适配时临时回退（改配置后重启 dsh） |
| 不变 | `message_end`、`error`、`ping`；存储里仍有模型输出的原文，该轮有直接发的组件时另存按顺序的 `events`，其余在读出时转换，旧会话不用迁移 |

blocking 返回与 `/v1/messages` 的每条消息（`events` 每项与流式帧同形，只是不带标识字段；相邻正文合并成一条 `message`）：

```json
{
  "event": "message", "message_id": "…", "conversation_id": "…", "mode": "advanced-chat",
  "answer": "明细见下表：\n\n",
  "events": [
    {"event": "message", "answer": "明细见下表：\n\n"},
    {"event": "table", "scene": "ask", "data": {"format": "markdown", "content": "| 项目 | … |"}}
  ],
  "metadata": {…}
}
```

`answer` 是全部正文拼起来的结果，只要文字的调用方可以只读它；要渲染卡片的按 `events` 顺序处理。

实现：`src/protocol.ts` 的 `ComponentSplitter` 把模型的逐字输出切成「正文 / 组件」，正文立即下发，只扣住末尾可能是半个开标签的几个字符；
组件等到闭合标签再整个交出。设计说明见仓库 `docs/DSH-Serve.md`「组件事件」。

## 每轮字段（0.17.0 起）

有些字段每次提问都可能不同，只在首条消息里给一次不够，如用户在组件（选项、表单、上传）上的操作数据 `interaction`。配置 `turnKeys` 列出它们的名字，每一轮都交给模型：

```text
[请求上下文]
interaction: {"target":{"componentId":"card-1"},"action":"select","payload":{…}}
[/请求上下文]

用户的提问
```

- **客户端加了新字段，把名字加进 `turnKeys` 就行，不用改代码**。首条消息给一次就够的（渠道、语种等）仍放 `contextKeys`。
- 放在 `inputs` 里或请求体顶层都行；两处都有时用 `inputs` 的，客户端不能用顶层字段盖掉网关注入的值。`null`、空文字和没传一样，不会出现这一段。
- 原样转交、不截断，单个字段超过 64K 字符返回 `400 invalid_param`。**内容的格式不检查**，由业务约定。`user_id` 这类身份字段不要放：这只是给模型看的文字，身份用 `getUser` 取。
- 历史消息里的 `query` 仍是用户的原话，不含这一段。
- 请求体顶层有没处理的字段时，日志里告警「请求里的字段 … 没有处理」，每个字段名在一次运行里只记一次。联调时客户端说传了、模型说没收到，先搜它。`inputs` 里没列出的字段不告警。

## 收发记录（0.16.0 起）

每次提问记一条「收到」和一条结局，用来判断回答没有正确返回时问题在 dsh 里还是它前面。写进业务日志（`ops-log` 0.5.0 起的 `dshServeLog`，`logs/app-*.jsonl`，插件 `client-api`、模块 `chat`）；没装它时不记，接口行为不变。

| 事件 | 什么时候 | 主要字段 |
| --- | --- | --- |
| `chat.received` | key 核对通过、读完请求体 | `user`、`reqId`、`traceId`，提问字数、附件数；续聊带会话号 |
| `chat.rejected`（warn） | 参数不对、会话不存在、正忙、超过并发上限等 | `status`、`code`。请求体读不出来的没有「收到」，只有这一条 |
| `chat.finished` | 响应发完或断开 | 会话号、`messageId`、`outcome`、`ms`、`chars`（正文字数）、`components`（组件数） |

`outcome`：`completed`；`error`（`partial: true` 表示已经答了一部分，这时接口按正常结束返回）；`disconnected`（对方先断开，`disconnectedMs` 是多久后断的）；`stopped`（用户点了停止）；`interrupted`（没人点停止却被取消：服务在停，或工作台那边打断的）。`completed` 但正文和组件都没有的带 `empty: true`，级别是 warn。

- 每个请求只有一条结局；有「收到」没有结局，说明还在回答、卡住了，或进程被强杀。
- `traceId` 取自请求头 `X-Trace-Id`，只收 64 位以内的字母、数字、连字符。
- 不记提问和回答的正文。`completed` 只说明 dsh 已经发出，不说明客户端收到了。

## 业务插件取当前用户（0.10.0 起）

工具要按当前登录用户查数、办事时，从服务 `dshServeTurnUser` 取，不要写死账号，也不要让模型把用户 id 填进工具参数：

```ts
async execute(args, exec) {
  const user = ctx.get('dshServeTurnUser')?.getUser(exec.agent.id)   // 网关注入的顶层 user，原样返回
  if (!user) throw new Error('无法确认当前登录账号，请重新登录后再试')
  // …
}
```

- **每次执行工具时现取**，不要在插件启动时取、不要缓存。用 `ctx.get(…)?.`，不要写进 `inject`，没装 client-api 时插件也能加载。
- **取不到就拒绝**，不要退回固定账号。只在一轮回答进行中有值：已结束、已停止、网页工作台里的普通对话、子 agent 的会话、定时任务都返回 `undefined`。工作台上设了调试参数的会话例外，见下节。
- 返回的是网关给的原文。去前缀、换成业务系统的账号由业务插件自己做；认不出的格式（如演示账号）也要拒绝。
- 正式请求的身份与 `inputs` 里的 `user_id` 无关，那个字段只是给模型看的文字。
- 机型、语种这类参数用 `getInputs(exec.agent.id)` 按字段取（0.13.0 起），返回这一轮的 `inputs`，没有时是 `undefined`。值没有校验过，用之前自己检查；**不要拿它里面的 `user_id` 当身份**。

## 调试参数（0.13.0 起，默认关闭）

发布前，研发在工作台上给自己的会话指定请求参数，效果和客户端带着同样的 `inputs` 进来一样：模型看到同样的「请求上下文」，业务插件用 `getUser` / `getInputs` 取到同样的值。对所有 agent 都可用，不限某个业务。界面在 [`component-debug`](../component-debug/README.md)。

```yaml
debugParams:
  enabled: true
  users: ["10001"]        # user_id 的可选项；anyUser: true 时改为随便填
  anyUser: false
  allowCustom: true       # 表单里可以再加任意名字的参数
  fields:
    - {key: user_id, label: 用户}
    - {key: language, label: 语种, options: [{value: zh, label: 中文}, {value: en, label: 英文}]}
```

- **首条消息发出后锁定**，要改就新建会话。会话标题自动起成「调试：问题开头」。
- `user_id` 决定 `getUser` 返回谁。**开了 `anyUser`，登录了工作台的人都能以任意用户的身份查数、办事**，只在工作台账号都可信时开。从名单里去掉（或关掉 `anyUser`）并重启后，旧会话也不再有身份。
- 不在 `contextKeys` 里的字段只有插件读得到，模型看不到；界面上会标出来，启动时也记一条告警。
- 用户会话设不了（403）；没登录工作台的调不了，带接口 key 也不行。每次保存记一条日志：会话、工作台账号、`user_id`。
- 参数存在 `{dataDir}/debug-params/`，一个会话一个文件。多实例时别的实例看不到，在那里打开就没有身份（插件会拒绝，不会认错人）。分叉出来的会话不带参数。
- 接口 `/dsh-serve/debug-params`：`GET` 取清单，`GET ?sessionId=` 取某个会话的，`POST {sessionId, inputs}` 保存。

## 用户工作区与会话文件（0.5.0 起）

每个用户的数据都能按用户找到，互不混放：

| 内容 | 位置 |
| --- | --- |
| 工作目录 | `{cwd}/users/{userKey}/`，新会话建在这里（dsh 容器上是 `/workspace/users/…`） |
| dsh 会话日志 | `$DSH_HOME/sessions/` 下按上面的目录自动分开 |
| 会话归属、会话名、问答、反馈 | `{dataDir}/users/{userKey}.json`，一个用户一个文件，用到时才读；或存 PG，见下节 |

- **工作台左侧按用户分组**：用户目录会登记成 dsh 工作区，名称就是用户 id。`registerUserWorkspaces: false` 只关登记，目录和会话不受影响。
- **工作区只管归类，不是权限**：能不能访问某个会话，始终以会话文件里的 `user` 为准；登记失败只记告警，不影响对话。
- **工作台上的用户会话只读**（0.12.0 起，`clientSessionsReadonly`）：能看、能分叉成新会话，不能发消息、停止、改名、归档等。规则、拦截位置和管不到的情况见仓库 `docs/DSH-Serve.md` 第六节。
- **目录不是沙箱**：不要因为分了目录就给面客的 agent 开通用文件工具，它能读到别人的目录。
- `userKey`：只含字母、数字、`_`、`-` 且不超过 64 位的用户 id 原样使用；其余的替换特殊字符再加哈希，不会跳出目录或互相撞名。
- 工作目录会出现在每次模型请求里（dsh 自带行为），所以模型看得到 `userKey`。

**从 0.4.x 升级**：启动时自动把 `conversations.json` 按用户拆开，全部写完后改名为 `conversations.json.migrated` 留作备份；旧会话照常列出、续聊，
但工作目录创建后不能改，仍在原来的 `cwd`，不会出现在用户的工作区里。
**退回 0.4.x**：先停 dsh，把 `conversations.json.migrated` 改回原名再装旧版；升级之后产生的会话和修改旧版看不到。

## 会话索引存 PostgreSQL（0.7.0 起，可选）

上表最后一行可以改存 PG，这样换 Pod、换容器后用户仍看得到自己的会话。对外接口不变。

和 [`session-postgres`](../session-postgres/README.md)（会话日志进 PG）**共用环境变量、一起切换**，变量说明见它的 README：

- 设了 `DSH_SERVE_SESSION_PG_HOST` 就用 PG，没设照旧用文件。开关不放配置：部署方覆盖 `config` 是整个替换，漏写会悄悄退回文件。
- `DSH_SERVE_SESSION_PG_IMPORT=1`：启动时把文件里 PG 还没有的会话搬进来。不改不删文件，可重复跑；读不了的文件跳过并告警。
- 表 `client_api_conversations` 自动建，每个会话一行。每次请求先取该用户版本号有变化的会话，所以换容器不会读到旧数据。
- 两个容器同时改同一个会话（0.11.0 起）：写时比较版本号，不一致就读回来合并再写，不会整条覆盖。消息两边都留；会话名、反馈两边都改了的以后写的为准；删除了的不会恢复。
- 库连不上时请求返回 500，恢复后不用重启；断库时没存上的那一轮，同一进程下次请求时补写。
- 退回文件：去掉 `DSH_SERVE_SESSION_PG_HOST` 重启。切到 PG 之后的会话不会回到文件。

## 配置项

全部有默认值，定义在 `src/index.ts` 的 `Config`；部署方在 profile 的 `cordis.patch.yml` 里按 id `dsh-serve-client-api` 覆盖（`config` 整个替换）。标「页面可改」的也能在配置页上改，见下文。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `apiKeyEnv` | `DSH_SERVE_CLIENT_API_KEY` | 接口 key 的凭据名；没配时所有请求 401 |
| `routePrefix` | `/v1` | 路由前缀 |
| `dataDir` | `$DSH_HOME/client-api` | 会话索引目录，每个用户一个 JSON 文件；存 PG 时只在导入时读 |
| `cwd` | 进程当前目录 | 工作目录的根，用户的会话建在 `{cwd}/users/{userKey}` 下 |
| `registerUserWorkspaces` | `true` | 把用户目录登记成 dsh 工作区；profile 没有工作区注册表时自动跳过 |
| `agentPreset` | 空 | 页面可改。新会话挂的 preset；留空或 profile 没有 preset 注册表时不挂 |
| `contextKeys` | `scene`、`channel`、`user_id`、`role_id`、`reference_time`、`language` | 页面可改。拼进首条消息的 inputs 字段 |
| `turnKeys` | `interaction` | 页面可改。每一轮都给模型看的请求字段，见「每轮字段」 |
| `componentEventAliases` | `[]` | 页面可改。除 `dsh-serve/component` 外，还当作组件事件接收的事件名 |
| `configPage` | `{route: /client-config, admins: []}` | 配置页的路径（留空则没有这个页面）；`admins` 是能改的工作台账号，留空则登录了的都能改 |
| `pingIntervalMs` | `10000` | 流式响应保活间隔 |
| `maxBodyBytes` | 4 MiB | 请求体上限 |
| `idleReleaseMs` | `600000` | 会话空闲多久（10 分钟）后从内存释放，下次续聊时从会话日志恢复，内容不丢。`0` 不释放，内存只增不减直到重启 |
| `maxConcurrentTurns` | `50` | 同时进行的回答数上限，超过时返回 `429 too_many_requests`（Dify 同名错误码），提示稍后再试，不留下空会话。`0` 不限 |
| `legacyComponentChannels` | `[]` | 保持旧格式（组件以 `<COMPONENT>` 原文留在正文里）的渠道，取 `inputs.channel` 的值；只作临时回退 |
| `clientSessionsReadonly` | `true` | 工作台上只能查看用户会话；关掉后恢复成能改（要重启） |
| `debugParams` | 关闭 | 工作台上的调试参数，见上文 |
| `gzipRequestUrls` | `[]` | 发往这些地址及其下级路径的请求，JSON 正文用 gzip 压缩（0.14.0 起），见下文 |

## 客户端接入配置页（0.15.0 起）

工作台「平台页面」→「客户端接入配置」（`/client-config/`）。能改预设模式、组件事件名、传给模型的上下文字段、每轮都传给模型的字段；保存后对下一次提问生效，不用重启，正在进行的回答不受影响。

- **和工作台「设置」里的默认预设互不影响**：那里管工作台自己新建的会话，这里管从客户端接口进来的会话。
- **存在哪**：经 dsh 自带的设置服务写进 profile 的 `cordis.patch.yml`，和手工改的是同一份，没在页面上的配置原样保留。文件里的注释可能不保留。
- **告警**：预设没选、不存在或不可用时，页面顶部提示。
- **权限**：要登录工作台；配了 `configPage.admins` 后只有名单里的账号能改，其他人只能看。名单只防误操作，不是安全边界，也不能在页面上改。账号名来自登录代理，没有登录代理时配了名单就谁都改不了。
- **记录**：谁、什么时候、从什么改成什么，追加在 `{dataDir}/config-history.jsonl`，页面显示最近 20 条。
- **限制**：装了 `component-debug` 时，它的同名配置 `componentEventAliases` 要另外改。多个实例共用一份插件目录时，其他实例要重启才读到新值（未验证）。

**加一个配置项**：在 `src/index.ts` 的 `Config` 里给它加 `.volatile()`，用的地方每次 `.get()` 现取，在 `current` 里带上，再在 `src/client-config.ts` 的 `FIELDS` 加一行。页面按这张表显示，已有的类型（选预设、一组名字）不用改页面。启动时只读一次的配置（路由、目录、密钥名）不适合放进来。

## 模型请求正文 gzip（0.14.0 起，可选，默认不开）

模型接口前面有 Web 应用防火墙、把正常提示词误判成注入而返回 403 时用。**对端必须支持 `Content-Encoding: gzip` 的请求**，否则打开后请求全部失败。填模型提供商的 `baseURL`：

```yaml
- id: dsh-serve-client-api
  config:
    gzipRequestUrls: ['https://llm.example.com/openai/v1']   # config 是整个替换，其余配置要一起写上
```

关闭：改回 `[]` 并重启。原理、适用范围和局限见仓库 `docs/DSH-Serve.md` 第六节。

代码在 `src/gzip-request.ts`，**打开后所有发往该地址的模型请求都经过它**：改之前先补题目，改完跑 `tests/gzip-request.test.ts`、`tests/e2e/gzip-request.mjs` 和 `tests/e2e/metrics.mjs`。

## 附件

- **上传** `POST /v1/files/upload`（multipart，字段 `file`）：返回格式沿用 Dify。**不限类型和大小**，限制由前置环节做。用户只认网关带的 `X-User-Id` 头，表单里的 `user` 忽略。
- **存储**：交给 dsh 附件服务，装了 `attachment-oss` 就进 OSS。png / jpg / webp / gif 按内容识别成图片，模型能直接看；其余（含上游图片校验不接受的）原样存成文件，模型拿到的是文件名、大小和路径，**有读文件的工具才看得到内容**。
- **引用** `files[]`：`local_file` 给 id，`remote_url` 给上传返回的 `source_url`。只能引用自己上传过的；外部地址返回 400，服务端从不按客户端给的地址下载。
- **地址**：`source_url` 和历史消息的 `message_files[].url` 是临时签名地址（默认 24 小时），历史每次读取都重新生成。没装 `attachment-oss` 时为空，前端改用 id 引用。
- **归属**：存 PG 时在表 `client_api_files`，否则在 `{dataDir}/files/`。

## 与 Dify 的差异

经网关与 Dify 1.18.0 逐接口对比过（只看技术层面）：状态码、Content-Type、错误体一致。差异：

- 流式只有 `message`、组件事件、`message_end`，没有 `workflow_*`、`node_*`、开头的 `ping`；组件按上节拆成独立事件，Dify 是夹在正文里的 `<COMPONENT>`；每帧带 `event:` 行；
- blocking 返回和消息列表的 `answer` 只含正文、多一个 `events` 字段（Dify 的 `answer` 是带 `<COMPONENT>` 的原文）；
- `metadata.usage` 只有 `latency`，没有 token 数和价格；
- 消息列表没有 `agent_thoughts`、token、价格字段，`parent_message_id` 为 `null`；
- 会话 `inputs` 只有调用方传的字段（Dify 会补齐 Start 节点的默认值）；
- `/parameters` 只有最少的字段。

## 已知限制

- **`X-User-Id` 和 `user` 不同时返回 `400 user_mismatch`**（0.11.0 起；没带这个头的照旧，`/parameters`、`/info` 不核对）。
- **会话在工作台上被归档后，提问返回 `400 conversation_archived`**（0.12.0 起；以前是空白回答）。在工作台上取消归档即可恢复。
- **没实现**：`POST /v1/workflows/run`、`sort_by`（固定按更新时间倒序）、会话名自动生成（取首问前 20 字）。
- **协议只能是「一次请求一条流」**：回复过程中继续发消息（连续对话）这个兼容层承载不了，同一会话上一轮没结束时再发返回 `400 conversation_busy`（配合 `session-postgres` 0.2.0，会话正在别的实例上回答、或者写入权已丢而本实例的工作台还在用它回答时也是它）。
- **同一用户同一时间只能由一个 dsh 实例处理**：会话文件在内存里有缓存、没有跨进程锁，dsh 会话也是单写者。多实例要按用户固定路由，每个实例用自己的 `DSH_HOME`；把用户换到别的实例时，目标实例要重启或从未加载过这个用户（存 PG 时没有后面这条限制：每次提问前会向 `session-postgres` 确认写入权，发现被别的实例接管过就释放旧的 Agent、重新恢复）。例外：会话是在本实例的工作台里打开的，这里释放不了，要重启 dsh。
- **空闲释放只管本插件打开的会话**：在 dsh 网页端打开的会话归网页端管，这里不释放。并发上限也只数经本接口来的回答，不含网页端对话。
- 客户端要认组件事件才能显示卡片；来不及适配的渠道可先用 `legacyComponentChannels` 回退。

## 开发

```bash
npm install
npm run check     # 类型检查 + 单元测试 + 构建 + lib/ 一致性；设了 DSH_SERVE_TEST_PG_URL 时连 PG 用例一起跑
```

`tests/plugin.test.ts` 用假的 dsh ctx 和真 HTTP 服务器按 Dify 协议断言（鉴权、流式帧、按用户隔离、stop、出错、并发、有无 preset），不起 dsh、不调模型。
