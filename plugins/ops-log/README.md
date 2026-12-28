# dsh 运维日志插件 ops-log

把 dsh 容器的**运维日志**写到数据目录（NAS 上，重建 Pod 不丢）。运维日志回答「服务出了什么事、谁在什么时候做了什么」，区别于会话日志（聊了什么）。插件只读观察，不改 dsh 的行为；它自己出错只写 stderr（`kubectl logs` 能看到 `ops-log:` 开头的行），不影响 dsh。

| 文件 | 说明 |
| --- | --- |
| `lib/index.js` | 插件主体：接 9 个来源（日志出口、插件状态、插件管理、插件离线包、配置保存、预设巡检、文件快照、请求与连接、启停记录） |
| `lib/util.js` | 打码、按行比较、日期等纯函数 |
| `tests/` | `node --test plugins/ops-log/tests/`，改 `lib/` 后、装进容器前跑 |
| `cordis.patch.yml` | 默认配置：目录 `/data/dsh/logs`、保留 60 天、预设巡检每 60 秒 |

配置项：`dir`（日志目录，数据目录不是 `/data/dsh` 时要改）、`retentionDays`、`presetIntervalMs`、`profileDir`（默认 `$DSH_HOME/profiles/web`）、`proxyKeyEnv`（默认 `DSH_SERVE_PROXY_KEY`，用来校验登录代理的信任头）、`packageScopes`（哪些 npm scope 算自己的插件，默认 `@dsh-serve`）。

## 日志在哪、长什么样

- `<dir>/ops-YYYYMMDD.jsonl`，每行一条 JSON；`ts` 是 UTC 时间。**文件按 UTC+8 的日期切分**（写在 `lib/util.js` 里，不随容器时区变）。口令类内容打码，单条截断 10 KB，超过保留天数的文件每天清理。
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
| `request` | `http` / `ws-open` / `ws-close` | `user`（登录代理的账号，校验过信任头）、`auth`（`proxy` / `bearer` / `cookie` / `none`）、`ip`、`method`、`path`、`status`、`ms` |

**谁做的**：网页上的每个操作都是一个 `POST /api/<服务>/<方法>` 请求，带着 `user`。查某次改动是谁做的，就找同一时间附近、路径对得上的 `request` 记录。`kubectl exec` 进容器的操作不经过登录代理，只能查到 `file` / `plugin` / `boot` 记录，查不到人。

**上传失败时 `request` 记录里仍是 HTTP 200**（错误在返回内容里），查上传问题要看附件目录有没有新文件。

谁在用这些日志：`deploy/restart-dsh`（重启前看最近有没有人提问）、`deploy/acceptance/regression` 的 D02（插件失败、预设不可用）和 L01（日志里没有密钥）。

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
