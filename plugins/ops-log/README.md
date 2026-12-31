# dsh 运维日志和业务日志插件 ops-log

把 dsh 容器的**运维日志**写到数据目录（NAS 上，重建 Pod 不丢）。运维日志回答「服务出了什么事、谁在什么时候做了什么」，区别于会话日志（聊了什么）。0.5.0 起还给业务插件提供写日志的接口，见「业务日志」。除了会话投影守卫（见下文），插件只读观察，不改 dsh 的行为；它自己出错只写 stderr（`kubectl logs` 能看到 `ops-log:` 开头的行），不影响 dsh。

| 文件 | 说明 |
| --- | --- |
| `lib/index.js` | 插件主体：接 9 个来源（日志出口、插件状态、插件管理、插件离线包、配置保存、预设巡检、文件快照、请求与连接、启停记录），并对日志做告警 |
| `lib/util.js` | 打码、按行比较、日期等纯函数；告警规则和计数（`DEFAULT_ALERT_RULES`、`createAlertTracker`） |
| `lib/projection-guard.js` | 会话投影守卫（0.3.0 起，见下文）。**站在主流程上**，改它有专门的规矩 |
| `lib/issues.js`、`lib/client.js` | 「平台问题」显示框（0.4.0 起，见下文）：把记录合并成问题的纯函数；工作台里的界面（手写、不经构建） |
| `lib/writer.js` | 写盘模块（0.5.0 起）：攒批异步写、内存和磁盘上限、清理。运维日志和业务日志共用 |
| `lib/app-log.js`、`lib/index.d.ts` | 业务日志接口：级别、限流、截断、打码；类型声明 |
| `tests/` | `node --test plugins/ops-log/tests/`，改 `lib/` 后、装进容器前跑 |
| `cordis.patch.yml` | 默认配置：目录 `/data/dsh/logs`、保留 60 天、预设巡检每 60 秒 |

配置项：`dir`（日志目录，数据目录不是 `/data/dsh` 时要改）、`retentionDays`、`presetIntervalMs`、`profileDir`（默认 `$DSH_HOME/profiles/web`）、`proxyKeyEnv`（默认 `DSH_SERVE_PROXY_KEY`，用来校验登录代理的信任头）、`packageScopes`（哪些 npm scope 算自己的插件，默认 `@dsh-serve`）、`alertRules` / `alertRepeatMs` / `alertWebhookEnv`（告警，见下文「告警」）、`projectionGuard`（会话投影守卫，默认开，`false` 关掉）、`issueRetainHours` / `issuesPanel`（平台问题，见下文）、`maxQueueMB`（运维日志的内存队列，默认 8）、`maxTotalMB`（运维日志文件总共多大，默认 10240，超过从最早的一天删）、`appLog`（业务日志，见下文）。

## 日志在哪、长什么样

- `<dir>/ops-YYYYMMDD.jsonl`，每行一条 JSON；`ts` 是 UTC 时间。**文件按 UTC+8 的日期切分**（写在 `lib/util.js` 里，不随容器时区变）。口令类内容打码，单段文本截断 10 KB、整条 64 KB（超了去掉长字段，标 `truncated` 和 `omitted`），超过保留天数或总量的文件每小时清理。0.5.0 起攒批异步写，最多晚约 1 秒落盘。
- 共有字段：`ts`、`source`、`event`、`pod`（Pod 名，重启前后能区分）。
- `<dir>/.snapshots/` 存 profile 文件的上一版，用来在下次启动时发现「dsh 没在跑时被改过」。

| source | event | 关键字段 |
| --- | --- | --- |
| `boot` | `start` / `plugins` / `stop` / `pruned` | 启动时的 dsh 版本、`dependencies`（各插件安装来源和提交号）、`installed`（版本）、文件哈希；`plugins` 是启动 5 秒后全部顶层插件的状态，失败的带 `error` |
| `log` | `error` / `warn` / `info` | `logger`、`message`；`replayed: true` 是插件装上前、从 dsh 内存缓冲里补记的 |
| `status` | `active` / `failed` / `inactive` / `disposed` | `plugin`、`entry`、`from`、`error`。只记顶层插件和任何失败 |
| `plugin` | `operation` / `install-state` / `install-log` / `changed` / `update-state` | 插件管理器的操作：类型、目标包、版本、阶段、pnpm 输出 |
| `plugin-pack` | `result` / `upload` / `install` / `rollback` / `export` / `denied` / `lock-busy` 等 | 插件离线包（`plugin-pack` 0.4.0 起）的操作：`user` 是登录代理的账号。**`result` 是一次安装或退回的结果**：`action`、`ok`、`pack`（包名）、`plugins`（按插件的包：每个插件 `名字@版本`）、`message`（没装成的原因），`rolledBack: true` 是换上以后没起来、自动退回了 |
| `config` | `commit` | 网页上保存的配置：`plugin`、`entry`、`config` |
| `preset` | `snapshot` / `broken` / `recovered` / `added` / `removed` / `poll-error` | 预设可用性变化，不可用时 `broken` 是 dsh 给的原因原文 |
| `file` | `changed` / `created` / `deleted` | `file`、`why`（`watch` 运行中发现，`since-last-snapshot` 启动时发现）、`removed` / `added`（改动的行，已打码） |
| `alert` | `raised` / `ongoing` / `webhook-error` / `rule-error` | 告警（0.2.0 起，见下文「告警」）：`rule`、`title`、`hint`（影响和处理办法）、`count`（这一条汇报的次数）、`total`（启动以来）、`subjects`（涉及几个会话或对象）、`since`、`sample`（一条日志原文） |
| `logs` | `dropped` / `day-limit` | 日志自己丢了东西：`file`（`ops` / `app`）、`queue`（内存满）、`disk`（写不进去）、`day`（当天超量）、`rate`（插件刷屏被限流） |
| `request` | `http` / `ws-open` / `ws-close` | `user`（登录代理的账号，校验过信任头）、`auth`（`proxy` / `bearer` / `cookie` / `none`）、`ip`、`method`、`path`、`status`、`ms` |

**谁做的**：网页上的每个操作都是一个 `POST /api/<服务>/<方法>` 请求，带着 `user`。查某次改动是谁做的，就找同一时间附近、路径对得上的 `request` 记录。`kubectl exec` 进容器的操作不经过登录代理，只能查到 `file` / `plugin` / `boot` 记录，查不到人。

**上传失败时 `request` 记录里仍是 HTTP 200**（错误在返回内容里），查上传问题要看附件目录有没有新文件。

谁在用这些日志：`deploy/restart-dsh`（重启前看最近有没有人提问）、`deploy/acceptance/regression` 的 D02（插件失败、预设不可用）和 L01（日志里没有密钥）。

## 业务日志（0.5.0 起）

业务插件记自己的日志用服务 `dshServeLog`，写到 `<dir>/app-YYYYMMDD.jsonl`。类型在 `lib/index.d.ts`；接口只加不改。

```js
async execute(args, exec) {
  const log = ctx.get('dshServeLog')?.logger('my-plugin', 'price').with({ sessionId: exec.agent.id })
  const t0 = Date.now()
  try {
    const rows = await query(args)
    log?.info('query.done', { ms: Date.now() - t0, rows: rows.length })
    return rows
  } catch (error) {
    log?.error('query.failed', { ms: Date.now() - t0, error })
    throw error
  }
}
```

- **用的时候现取**，不要存起来；**不要写进插件顶层的 `inject`**，否则没装本插件（或版本低于 0.5.0）时整个插件起不来。
- **工具里一定传 `sessionId`**（`exec.agent.id`）：用户、第几轮靠它自动补，按会话查也靠它。
- 事件名用固定的英文点分写法（`query.failed`），变化的内容放字段里，否则没法按事件筛选，「平台问题」里也合并不了。
- 任何调用都不抛错、不返回 Promise、不等写盘。

| 级别 | 什么时候用 |
| --- | --- |
| `error` | 这件事没做成，需要有人看。会进「平台问题」 |
| `warn` | 做成了但不正常，或走了退路 |
| `info` | 关键步骤的结果，每次工具调用一到三条 |
| `debug` | 只在排查时需要的细节，默认不记 |

**不要记**：对话全文、接口返回的整份业务数据、口令、个人信息。记编号、数量、耗时、状态码、错误原文。打码只认口令类的字段名和写法，拦不住业务数据。

**一行的字段**：`ts` / `t`（时间，ISO 和毫秒）、`pod`、`level`、`plugin`、`module`、`event`、`sid`（会话号）、`turn`（第几轮，不在回答中为空）、`user`、`msg`、`err`（`name` / `message` / `code` / `stack` / `cause`）、`reqId`、`traceId`，其余的在 `data`。`user` 先取本轮网关用户，取不到按会话目录认，**只供查日志，不能用来鉴权**。

**大小和性能**：先过滤级别和限流，再截断、打码、转成一行放进内存队列。满 1 秒、攒够 256 KB 或来了 error 时异步写一批，同一时间只有一批在写；停止时同步写完。典型的一条约 0.01 毫秒。

| 配置（`appLog` 下） | 默认 | 说明 |
| --- | --- | --- |
| `level` / `levels` | `info` / 空 | 默认级别；按插件单独调，如 `{my-plugin: debug}` |
| `maxLineKB` | 10 | 单条上限。字符串 1000 字符、堆栈 4 KB、对象 4 层、数组 20 项；仍超就去掉 `data`，保留关键字段，标 `truncated` 和原大小 |
| `maxQueueMB` | 8 | 内存队列（含正在写的）。满了先丢 debug / info |
| `maxDayMB` | 1024 | 每天，超过后只记 warn / error，超过 1.2 倍全部停记，次日恢复 |
| `maxTotalMB` / `retentionDays` | 10240 / 60 | 总量和天数，先到先删最早的 |
| `perSecond` / `burst` | 50 / 500 | 每个插件的限流；warn / error 单独计 |
| `flushMs` | 1000 | 攒多久写一次 |

改配置按要重启 dsh 算（能不能热生效**未验证**）。覆盖 `config` 是整个替换，`dir` 等原有的项要一起写上。

```bash
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"sid\":\"<会话号>\"" $L/app-*.jsonl'              # 一个会话的业务日志
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"event\":\"chat\." $L/app-<日期>.jsonl | tail'      # 每次提问的收到和结局
```

## 平台问题（0.4.0 起）

工作台左侧栏多一行「平台问题」，有问题时图标右上角带红点；点开后主区域列出问题。目的是让「出事了」不用翻日志也看得见。登录了的账号都能看。

**收什么**（都来自本插件已经在记的运维日志，不另外采集）：

| 类别 | 来自 | 说明 |
| --- | --- | --- |
| 业务报错 | 业务日志的 `error`（0.5.0 起） | 按「插件 + 模块 + 事件」合并成一条，原文里带最近一次的会话号 |
| 报错日志 | `log` / `error` | dsh 和所有插件 error 级别的日志。会话投影守卫的报告也在这里 |
| 插件加载失败 | `status` / `failed` | 恢复启用之前一直算「正在发生」 |
| 入口预设不可用 | `preset` / `broken` 等 | 恢复可用之前一直算「正在发生」 |
| 告警 | `alert` / `raised`、`ongoing` | 被规则提级的日志（见下文「告警」），每条规则一条问题，带影响和处理办法 |

warn 及以下级别的日志、请求记录**不收**：量太大（一天上千条很常见），会把真正的问题淹掉。某种 warn 确实说明出事了，就在 `alertRules` 里加一条规则把它提成告警。

**怎么合并和消失**：

- 同一种问题合并成一条：类别、来源相同，正文去掉会话号、数字这些会变的部分之后相同。只累加次数，更新最近时间和原文。
- 最后一次出现之后过了 `issueRetainHours`（默认 48）小时自动消失；插件加载失败、预设不可用在恢复之前不消失。没有「已处理」按钮。记录本身仍在运维日志里。
- 重启后还在：启动时从保留期内的运维日志和业务日志重建，次数不丢也不重复算。上一次进程留下的「正在发生」不带过来，新进程会自己重新报。
- 最多留 200 条，超了丢掉最久没出现的。

**接口**：`GET /dsh-serve/issues`（要登录，没登录 401）返回 `{now, pod, retainHours, total, active, items}`，每条 `{id, kind, kindLabel, origin, title, hint, first, last, count, sample, active}`。界面每 60 秒取一次，也可以点「刷新」。

| 配置 | 说明 |
| --- | --- |
| `issueRetainHours` | 问题不再出现后保留多久，默认 `48` |
| `issuesPanel` | `false` 时不提供接口（界面里会显示加载失败），默认开 |

- 只看得到**本实例**的问题；多实例时各看各的。
- 原文里可能有路径、会话号；口令类内容在写日志时已经打码。
- 界面用的是 dsh 的插槽 `sidebar.panellist` 和 `main`，和「平台页面」入口一样：升级 dsh 后要在浏览器里看一眼入口还在不在。只在无头 Chromium 里对着 dsh 0.4.0-rc.1 看过，没有在别的浏览器和真实部署上看过。
- 它是工作台里的一个面板，没有自己的网址，所以不登记到「平台页面」。

## 会话投影守卫（0.3.0 起）

**除了 `lib/projection-guard.js`，本插件只读观察、不改 dsh 的行为。这个文件是例外。**

dsh 把一个会话的全部投影状态（标题、是否空白、各插件注册的状态）打成一份存盘，存之前整体校验是不是纯 JSON。任何一个插件的状态里有值为 `undefined` 的字段，整份拒写：这个会话的标题和列表信息落不了盘，**dsh 重启后它从工作台的会话列表里消失**。同一入口下所有会话都受影响，而回答照常、表面上看不出来。

守卫把这件事挡在源头：

- **做什么**：包住 dsh 登记会话状态的入口（`sessionData.register`），给之后登记的每个要存盘的状态的 `init` / `apply` 套一层，产出的状态里值为 `undefined` 的键当场去掉（含嵌套对象）。JSON 往返本来也会丢掉这些键，含义不变。状态合规时原样返回，不产生新对象。
- **报告**：发现一处就打一条 error 级别的日志，点名是哪个投影的哪个字段，例如 `会话投影 "x.y" 的状态里有值为 undefined 的字段 "view.followups"，已替它去掉`。同一个投影的同一个字段每次启动只报一次。看到这条日志，让注册那个投影的插件改成 `null` 或不写这个键。
- **包不到的**：守卫装上之前已经登记的状态。dsh 自带的投影比插件先登记，它们是合规的；业务插件一般随入口预设加载，在守卫之后。真有包不到的，下文「告警」的 `projection-cache-stale` 仍会报。
- **管不了的**：别的不合规（`Map`、`Date`、类实例、`NaN`、循环引用）不处理，原样放过，同样由告警兜底。
- **关掉**：配置 `projectionGuard: false`，重启生效。

### 这段代码站在主流程上

装上以后，每个会话的每条事件、每个投影的折叠结果都经过它。它和插件其余部分不一样：其余部分出错只是少记几行，**它出错影响的是所有会话的状态**。所以：

- 单独一个文件，保持很小；自己出错时报一次、原样交出原函数的结果；原函数抛的错原样抛出。
- 确认过干净的对象记下来，下次直接跳过：状态是不可变更新的，一条事件只新走变了的那部分。
- **要改先补题目，改完下面两套必须全过**，并在提交说明里写明动了这个文件：
  - `node --test plugins/ops-log/tests/projection-guard.test.mjs`
  - `tests/e2e/ops-log.mjs` 第 3b、3c 节：真实 dsh 上写坏投影的会话回答照常、缓存写进去、重启后还在工作台列表里；守卫关掉时告警照常。
- **装到线上之后**：先真的提问一次，看运维日志里有没有 `会话投影守卫` 开头的 error，再跑项目自己的回归。回退：配置里关掉，或换回上一个版本。
- 包的是上游服务实例上的方法，不是公开的扩展点：**升级 dsh 后要重跑上面两套**。上游把入口改了名时守卫装不上，会打一条 error（`会话投影守卫没装上`），其余功能不受影响。

## 告警（0.2.0 起）

运维日志记下了所有告警级别的日志，但没人会主动去翻。有些日志一出现就说明**已经在出事、而且表面上看不出来**，插件把这类日志主动报出来。

**内置规则**（`lib/util.js` 的 `DEFAULT_ALERT_RULES`）：

| 规则 | 命中什么日志 | 说明什么 |
| --- | --- | --- |
| `projection-cache-stale` | 来源 `session-projection-cache`、正文含 `cache stays stale`（会话关闭瞬间偶发的 `flush on a closed handle` 不算） | dsh 给每个会话存一份投影缓存（标题、是否空白、各插件注册的状态），整份一起校验、一起写。写失败时回答照常、页面上也看不出来，但 **dsh 重启后这些会话会从工作台的会话列表里消失**（聊天内容还在会话存储里）。最常见的原因是某个插件注册的会话投影状态里有值为 `undefined` 的字段：一个插件写错，同一入口下所有会话都受影响 |

**报到哪里**（同一条告警三处都有）：

1. 运维日志里一条 `source: "alert"` 的记录；
2. 进程的标准错误里一行 `ops-log: ALERT …`（`kubectl logs`、`docker logs` 能看到，接了容器日志采集的可以直接按 `ops-log: ALERT` 配告警）；
3. 配了 webhook 时 POST 一条 JSON：`text`（一段能直接读的文字）、`rule`、`event`、`title`、`hint`、`count`、`total`、`subjects`、`since`、`sample`、`pod`、`source: "dsh-serve-ops-log"`。5 秒超时，发不出去记一条 `alert` / `webhook-error`，不重试。

**不刷屏**：同一条规则第一次命中立刻报（`raised`）；之后只计数，每过 `alertRepeatMs`（默认 1 小时）还在发生就再报一条带次数的（`ongoing`）；不再发生就不再报。计数只在内存里，重启后重新从 `raised` 开始。

| 配置 | 说明 |
| --- | --- |
| `alertRules` | 追加或改写规则，每条 `{id, logger?, pattern, title, hint?}`：`pattern` 是对日志正文的正则，`logger` 省略则不限来源。和内置规则同 `id` 的按字段覆盖；`{id, disabled: true}` 关掉一条。写错的规则跳过并记一条 `alert` / `rule-error`，不影响其余规则 |
| `alertRepeatMs` | 持续发生时多久再报一次，默认 `3600000` |
| `alertWebhookEnv` | 存 webhook 地址的环境变量名，默认 `DSH_SERVE_ALERT_WEBHOOK_SECRET`。没设这个变量就不推。**地址只从环境变量读**（地址里通常带口令），不写进配置文件，也不进日志 |

- webhook 发的是通用 JSON，**没有按任何一家聊天工具的机器人格式适配**；对方要求特定格式的，中间加一层转换。和真实的接收方对接**未验证**，题目里用的是本机的假接收端。
- dsh 起 shell 子进程时会不会把 `DSH_SERVE_ALERT_WEBHOOK_SECRET` 滤掉**未验证**；能用 dsh 终端的人可能读得到它，和其他口令类环境变量同样对待。
- 已经从工作台列表里消失的会话，原因修掉以后用 `deploy/projcache-repair.mjs` 找回，步骤见 `deploy/README.md`「会话从工作台列表里消失了」。
- 装到项目上之后，验收里加一条「本次启动以来没有告警」（参考实现 `deploy/acceptance/regression` 的 D03），这样换装了写坏投影的插件，当场就会发现。

```bash
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"source\":\"alert\"" $L/ops-*.jsonl | tail'       # 有没有告警
```

## 常用查询

容器里有 node，没有 jq。`<命名空间>`、`<dsh 名>` 换成自己的，`$L` 是日志目录：

```bash
K='kubectl -n <命名空间> exec sts/<dsh 名> -c dsh --'
$K sh -c 'L=$DSH_HOME/logs; ls -la $L'                                                   # 每天的文件和体积
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"source\":\"preset\"" $L/ops-*.jsonl | tail'       # 预设可用性变化
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"event\":\"failed\"" $L/ops-*.jsonl | tail'        # 插件失败
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"source\":\"\(plugin\|config\|file\)\"" $L/ops-<日期>.jsonl'   # 当天的变更
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"source\":\"plugin-pack\",\"event\":\"result\"" $L/ops-*.jsonl | tail'   # 谁在什么时候更新了哪些插件，成没成
$K sh -c 'L=$DSH_HOME/logs; grep -h "\"user\":\"<账号>\"" $L/ops-<日期>.jsonl | grep -v commands/list | tail'
```

## 预设「加载失败」怎么查

先读源码猜原因容易判断错（报错截图可能只是某个瞬间）。按这个顺序查：

1. **现在还在不在**：看预设当前状态，以及最近有没有会话在正常使用它。
2. **对时间线**：预设记录（上面的 `preset` 查询）、插件安装记录、profile 文件修改时间、Pod 重启时间，和报错时间对一下。分批装插件期间依赖没装齐，可能短暂失败。
3. **最后才读源码**。读代码得出的只是假设，没有现场数据证实前，不提改容器的方案。

## 安装、更新、卸载

和其他插件一样从仓库按提交号安装（`<安装地址>` 形如 `<仓库地址>#<40 位提交号>&path:/plugins/ops-log`，见 `deploy/README.md`「插件」）：

```bash
node --test plugins/ops-log/tests/
kubectl -n <命名空间> exec sts/<dsh 名> -c dsh -- sh -c 'cd /tmp && dsh plugin --profile web add "<安装地址>"'
kubectl -n <命名空间> rollout restart sts/<dsh 名>   # 新装的包会热加载，重启一次确保干净；换版本则必须重启
```

也可以按本地插件装（不经 Git，适合临时改动）：把本目录拷到容器的 `$DSH_HOME/local-plugins/ops-log`，再 `dsh plugin --profile web add file:$DSH_HOME/local-plugins/ops-log`。注意同一路径的 `file:` 依赖 pnpm 不会重新拷贝，更新时要先 `remove` 再 `add`（`deploy/plugin-release.sh new --local plugins/ops-log` 会这样做）。

卸载：`dsh plugin --profile web remove @dsh-serve/dsh-plugin-ops-log` 再重启；日志文件留在数据目录，不会被删。
