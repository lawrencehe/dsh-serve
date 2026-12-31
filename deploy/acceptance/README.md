# 测试

> **这是「装到某个项目之后」的验收脚本的参考实现，不是本仓库的测试集，不进 CI。** 从一套在线上跑过的脚本参数化改写而来，改写后只做过语法检查，**没有在真实集群上跑过**。新项目拿去改成自己的题目集，放进自己的仓库。本仓库自己的题目（服务化插件的目标域）在 [`tests/`](../../tests/README.md)。

部署层面的自测、压测、NAS 测试和整体回归。插件自己的单元测试在各插件的 `tests/` 里（仓库根 `node scripts/check.mjs`），不在这里。

所有脚本读和部署同一份环境文件（`deploy/env`，可用 `DSH_SERVE_ENV` 换；密钥文件同理），shell 脚本经 `lib/common.sh`，运维机上跑的 `.mjs` 经 `lib/env.mjs`。在 dsh 容器里跑的脚本只读容器自己的环境变量。下面命令里的 `<命名空间>`、`<dsh 名>` 是环境文件的 `DSH_SERVE_NAMESPACE`、`DSH_SERVE_DEPLOY`。

## 一览

| 脚本 | 测什么 | 在哪跑 | 重启服务 | 调真实模型 | 留下什么 |
| --- | --- | --- | --- | --- | --- |
| `selftest/upload-selftest.mjs` | 数据目录属主；走真实上传接口传一张图、一个文本文件 | dsh 容器里 | 否 | 否 | 一个空白会话、两个很小的附件（按内容去重） |
| `selftest/attachment-oss-selftest.mjs` | 附件进对象存储：dsh 标准接口和 client-api 各传一次，模型看图，清掉本机缓存后追问 | dsh 容器里 | 否 | **是**（两问，要能看图） | 两个测试会话、3 个很小的附件 |
| `selftest/pg-selftest.sh`（题目在 `pg-selftest.mjs`） | **新平台部署好 PG 之后先跑它**，单主机和 K8S 都能用：18 题，建会话查库、改库看会话跟着变、重启后从 PG 恢复 | 单主机：主机上；K8S：运维机 | 带 `--restart` 时一次 | **是**（约 8 问） | 库里留测试会话的聊天内容行 |
| `selftest/session-pg-selftest.mjs` | 会话确实从 PG 读：改库、造会话、删会话，看模型和网关的返回 | 运维机 | **是，一次**（约 1 分钟） | **是** | 库里留测试会话的聊天内容行 |
| `selftest/nas-selftest.mjs` | NAS 上的文件操作：属主、chmod、硬链接、改名、fsync | 挂着 NAS 的容器里 | 否 | 否 | 无（临时目录跑完删掉） |
| `regression/run.mjs` | 整体回归：部署、NAS、鉴权、会话 PG、多用户隔离、附件、运维日志，外加业务方的行为题 | 运维机 | 否 | **是** | 库里留聊天内容行，桶里留 1 个很小的图片 |
| `loadtest/run.sh` | 单容器压测：并发、驻留会话的内存、空闲释放后续聊 | 运维机（起独立 Pod） | 否（不碰线上容器） | 否（假模型） | 跑完 `down` 即无 |
| `loadtest/nas-startup.sh` | NAS 和节点本地盘上的启动耗时、插件装卸耗时 | 运维机（起独立 Pod） | 否 | 否 | NAS 上 `<子目录>/test/bench`，要自己删 |
| `nas-e2e/run.sh`、`cut.sh` | NAS 上的整套环境：按真实清单部署测试实例，跑续聊、网页改配置、装卸插件、断网恢复、NAS 对本地盘的压测 | 运维机（起独立 Pod / Deployment） | 否 | 否（假模型、临时 PG） | NAS 上 `<子目录>/test/e2e`，要自己删 |

## 什么时候跑什么

| 改了什么 | 跑 |
| --- | --- |
| 清单模板、换存储、升级 dsh | `upload-selftest`，再跑 `regression` |
| `attachment-oss` / `client-api` 插件、`DSH_SERVE_ATTACHMENT_OSS_*` | `attachment-oss-selftest` |
| `session-postgres` / `client-api` 插件、`DSH_SERVE_SESSION_PG_*` | `pg-selftest.sh --restart`；K8S 上要连业务网关一起测，再跑 `session-pg-selftest --restart`（都挑没人用的时候） |
| 发布了任何插件、入口 preset、提示词 | `regression` |
| 调资源配额、client-api 的并发和空闲释放参数 | `loadtest` |
| 换 NAS 规格或类型、改挂载结构 | `nas-selftest`、`nas-startup.sh`、`nas-e2e` |

## 会话库自测 pg-selftest

```bash
sudo ./pg-selftest.sh --restart                                    # 单主机（离线包装的在 <安装目录>/app/selftest/）
deploy/acceptance/selftest/pg-selftest.sh --k8s <命名空间> <dsh 名> --restart    # K8S，只支持 1 个副本
```

题目在 dsh 容器里跑，用容器自己的环境变量连库，主机上不需要 psql 和 node，也不用另配参数；库在本机容器还是外部都一样。前提是已经配好模型。

| 题 | 确认什么 |
| --- | --- |
| P01 | 4 张表都在 |
| P02～P05 | 新会话有回答，会话表、内容表、会话列表表里都有对应记录，归属、条数、序号、内容都对 |
| P06、P07 | 续聊后库里条数增加；别的用户看不到、打不开 |
| P08 | 改库里的会话列表表：**不重启**，标题和历史消息立即跟着变 |
| P09、P10 | 直接在库里造的会话能列出、打开、续聊；标记删除立即消失 |
| P11 | 接口删除后，库里标成已删除 |
| R01、R02 | 重启后会话都还在，删掉的不出现 |
| R03～R06 | 重启后改库：历史消息和**模型的回答**都是新值；没改的对照会话是原值 |
| R07 | 全库每个会话的条数和序号连续 |

- **改聊天内容表（`session_events`），已经打开的会话不会立即变**：dsh 把会话留在内存里，重启或空闲释放后才重新读库。这是正常的，所以这一项放在重启之后判。改会话列表表要同时更新 `rev`，否则也察觉不到。
- 不带 `--restart` 只跑 P 开头的题。最近 5 分钟有别人的会话在写就不重启，退出码 3。
- 测试账号固定是 `DSH-TEST-PG-01`、`-02`，只改自己新建的会话。
- 验证程度：单主机 + 外部 PostgreSQL 18 上跑过，全部通过；没设库地址、地址不通、口令错时都会报失败。**`--k8s` 没有在真实集群上跑过。**

## selftest/

```bash
# 在 dsh 容器里跑的三个：脚本从标准输入送进去
kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/upload-selftest.mjs
kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/attachment-oss-selftest.mjs
kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/nas-selftest.mjs
# 在运维机上跑（要 kubectl、psql）
node deploy/acceptance/selftest/session-pg-selftest.mjs --restart
```

- 都是失败退出码 1。前两个要求装了 `proxy-auth` 插件（靠信任头过工作台接口的鉴权）。
- **上传失败时 HTTP 仍是 200**，错误在返回内容里，所以 `upload-selftest` 判断的是返回内容里的 `ok`。
- `attachment-oss-selftest` 的可选开关用 `env` 传：`… -c dsh -- env BIG_MB=50 node --input-type=module - < …`。`BIG_MB` 加测大文件（测完按输出的 key 自己删），`MOCK_MODEL=1` 不核对模型回答的内容，`OSS_PREFIX` 是插件配置的桶前缀，`TEST_INPUTS` 是提问时带的 inputs（JSON）。对象是否真在桶里，用输出的 key 另外到桶里核对。
- `session-pg-selftest` 一路经业务网关（`DSH_SERVE_GATEWAY_URL`，身份头按 `DSH_SERVE_GATEWAY_HEADERS`），一路在容器里直连 client-api；最近 5 分钟有别人的会话在写就不重启、直接退出（退出码 3）。它直接改库，库地址用 `DSH_SERVE_TEST_PG_HOST`（运维机能连到的地址）。

## regression/

```bash
node deploy/acceptance/regression/run.mjs                  # 平台检查 + core 档行为题
node deploy/acceptance/regression/run.mjs --full           # 加上 full 档行为题
node deploy/acceptance/regression/run.mjs --only P,U01     # 按编号前缀挑
node deploy/acceptance/regression/run.mjs --only B01 --repeat 5
node deploy/acceptance/regression/run.mjs --list           # 只列行为题，不连任何系统
```

- 退出码：0 全过，1 有失败，2 环境不通（没有开始测）。逐题原文、工具、耗时存 `deploy/acceptance/regression/out/<UTC 时间>.json`（`OUT` 可换目录）。
- 要 `kubectl`、`psql`，以及环境文件里「测试」一节的参数：网关地址、身份头、两个测试用户、`DSH_SERVE_TEST_PG_HOST`。
- **影响**：调真实模型；用两个测试用户建会话，跑完从列表删除（库里聊天内容行仍留着）；每次留 1 个很小的图片在桶里。不重启、不碰别人的会话。

**平台检查**（写在 `run.mjs` 的 `platform` 里，和业务无关）：

| 编号 | 检查 |
| --- | --- |
| D01 | Pod 就绪、没重启过，网关连得上 dsh |
| D02 | 插件没有失败的、预设可用（读运维日志，要装 ops-log） |
| D03 | 本次启动以来运维日志里没有告警（要装 ops-log 0.2.0 起；例如某个插件把会话投影状态写坏，会话重启后会从工作台列表里消失）。**这一项还没在真实集群上跑过，未验证** |
| N01 | 持久目录都在 NAS 上、属主是运行用户、能写；数据目录权限 700（至少上传过一次附件之后才是 700，先跑 `upload-selftest`） |
| A01 | 未登录进不了工作台，公网 `/v1` 被拦，网关不带身份被拒 |
| P01 | 流式回答、历史、PG 三处一致；改名、反馈、删除落 PG；会话没有写回旧的文件目录 |
| P02 | 阻塞式返回、错误码（空问题 400、不存在的会话 404） |
| P03 | 同一会话并发提问被拒、停止生效、停止后能续聊 |
| U01 | 别人的会话看不到、打不开、续不了、改不了、删不了 |
| F01 | 经网关上传图片、存进对象存储、模型看图、历史带地址；别人不能引用 |
| L01 | 请求记进当天运维日志，日志里没有密钥 |

P01、P03、F01 靠模型配合（记住一个暗号、写一篇长文、认出红绿蓝）：入口 preset 对这类和业务无关的问题一律拒答时，这几项会失败，要么让入口放行，要么把题目改成业务内的等价问题。

**行为题**（业务方自己加）：原项目的业务题（各业务能力、安全拦截等）都没有带过来。把 `cases.example.jsonl` 复制成同目录的 `cases.jsonl`（或用 `DSH_SERVE_REGRESSION_CASES` 指到自己仓库里的文件），一行一题：

```json
{"id":"B02","level":"full","area":"业务","why":"多轮指代","repeat":3,"turns":[{"q":"…","tools":["^my_tool_list$"]},{"q":"…","all":["…"],"none":["…"],"noTools":["^my_tool_write"],"events":["…"]}]}
```

| 字段 | 含义 |
| --- | --- |
| `id`、`area`、`why` | 编号（`--only` 按前缀挑，不要和平台检查的编号重复）、归类、这题防什么 |
| `level` | `core` 每次都跑，`full` 只在 `--full` 时跑 |
| `repeat` | 至少跑几遍；模型不稳定的题（安全类）设 3～5 |
| `turns[].q` | 这一轮的提问；多轮在同一个会话里 |
| `turns[].all` / `none` | 回答必须命中 / 不许命中的正则（不分大小写，支持 Unicode 属性） |
| `turns[].tools` / `noTools` | 必须调用 / 不许调用的工具名正则；`"noTools":["."]` 表示不许调任何工具 |
| `turns[].events` | 流里必须收到的组件事件名 |

每轮另外固定检查：流里没有 error、正常结束、回答非空、正文没有内部标记（`DSH_SERVE_REGRESSION_LEAK`），设了 `DSH_SERVE_REGRESSION_ALLOWED_TOOLS` 时还检查没用名单以外的工具（面客会话不该拿到 shell / 读写文件的工具）。工具调用从 PG 的会话事件里取，不靠回答自述。

通过标准：

- 全部通过才算过。跑多遍的题有一遍不过就算不过：不稳定当问题查，不靠重跑变绿。
- 不过时先判断是系统错还是题目错；改题目要说明理由，不为了通过而放宽。
- 题目只判**能自动判对错的**：走没走对工具、标准数字、该拒绝的拒绝没有。文笔和完整性不判；实时数据只判工具和格式，不核对数值。
- 新出现的问题按根因配题：能进插件单元测试的先进插件，跨插件或要真实模型的才加到这里。

## loadtest/

用假模型（`mock-llm.mjs`，OpenAI 兼容流式接口），不花钱、不联网；被测 Pod 用线上同一个镜像和一份**脱敏后**的线上插件目录，不挂真实密钥和持久卷。

```bash
deploy/acceptance/loadtest/run.sh driver                 # 起假模型 + 发压端
deploy/acceptance/loadtest/run.sh dsh 1 1Gi 700          # 建被测 Pod：CPU、内存、堆上限（MB）
deploy/acceptance/loadtest/run.sh conc 10,25,50 60       # 并发档：每档 N 人一问接一问，量 60 秒
deploy/acceptance/loadtest/run.sh fill 100,300 2 25      # 驻留档：不断开新会话，看空闲会话占的内存
deploy/acceptance/loadtest/run.sh resume 50 700          # 各问一句 → 等空闲释放 → 续问，看内存和续聊
deploy/acceptance/loadtest/run.sh down
```

- **脱敏**：模型提供商的 `baseURL` 自动换成假模型；业务后端的地址用环境文件的 `DSH_SERVE_LOADTEST_SED` 换掉。换完还有别的外部地址，脚本会停下、不起被测 Pod（要留的写进 `DSH_SERVE_LOADTEST_ALLOW_RE`）。凭据文件不会拷过去，但插件目录的 `cordis.patch.yml` 里如果直接写了密钥，会被带进压测 Pod：密钥应当放凭据或环境变量。
- **假模型怎么答**由 `mock-plans.json` 定，默认每轮直接回答、不调工具。要测带工具的回合，照 `mock-plans.example.json` 填业务插件里不联网的真实工具，步数分布尽量对齐真实会话；入口有分类器之类不带工具的前置请求时，用 `noToolReplies` 给出它期望的回答。
- 每问的内容用 `LOAD_QUERY` 换，`inputs` 用环境文件的 `DSH_SERVE_TEST_INPUTS`。
- 被测 Pod 和发压 Pod 放在两个节点（`DSH_SERVE_TEST_NODE_DSH` / `_DRV`），互不抢 CPU；压测会吃满被测 Pod 的配额，挑节点时避开线上 dsh 所在的节点，或在低峰做。
- 输出每档一行 JSON：轮数、错误数、首字和整轮耗时的分位数、每分钟轮数，以及探针（`probe.cjs`）给的事件循环延迟、CPU、内存。`fill … 1`（最后一个参数）每档写一份堆快照，`run.sh snaps` / `getsnap` 取回后用 `heapdiff.mjs` 对比。
- `CLIENT_API_REF=<提交>` 把被测的 client-api 换成本仓库某个提交的版本（要求 `lib/` 已经构建并提交）；`CLIENT_API_CONFIG` 覆盖它的配置。
- 运维机到集群的上行太慢、直传卡住时 `UPLOAD=oss`：经对象存储中转（私有对象 + 15 分钟签名地址，用完即删），要填 `DSH_SERVE_RELAY_OSS_*` 并装 `ossutil`。

`nas-startup.sh`：`seed` 把脱敏的插件目录放到 NAS 的测试目录；`bench` 对比 NAS 冷启动、热启动和本地盘的启动耗时（`startup.mjs`：从拉起进程到端口可连、再到接口返回 200）；`plugin` 量复制版本目录、卸载和重装一个本地插件的耗时。`plugin` 要求那个插件是按 `file:` 装在 `local-plugins/` 下的，全部从 Git 装的部署跑不了这一项。

## nas-e2e/

按**渲染好的真实清单**（`deploy/out/k8s.yaml`）生成测试用 Deployment：挂载和启动前步骤照搬，密钥全部换成假值，PG 换成 Pod 里的临时库，目录挪到 NAS 的 `<子目录>/test/e2e/`。用来在不碰线上的前提下验证「这份清单在这个 NAS 上能不能用」。

```bash
deploy/render.sh && deploy/acceptance/loadtest/nas-startup.sh seed      # 前置
deploy/acceptance/nas-e2e/run.sh up
deploy/acceptance/nas-e2e/run.sh deploy '{"name":"<dsh 名>-nas-e2e-a","inst":"t1","release":"r0","node":"<节点>"}'
deploy/acceptance/nas-e2e/run.sh case seed <dsh 名>-nas-e2e-a 3          # 建 3 个会话，最后一行输出 JSON
deploy/acceptance/nas-e2e/run.sh case resume <dsh 名>-nas-e2e-a '<上一步的 JSON>'   # 续聊：会话号不变、历史加一
deploy/acceptance/nas-e2e/run.sh case web <dsh 名>-nas-e2e-a <插件包名> <安装地址>   # 网页接口改设置、卸载再安装插件
deploy/acceptance/nas-e2e/run.sh case list <dsh 名>-nas-e2e-a            # 会话列表耗时、缺标题的数量
deploy/acceptance/nas-e2e/cut.sh 60                                             # NAS 断网 60 秒再恢复
deploy/acceptance/nas-e2e/run.sh bench 50 60                                    # NAS 对本地盘，约 15 分钟
deploy/acceptance/nas-e2e/run.sh down
```

- `deploy` 的 JSON：`name`、`inst`（实例目录名）、`release`（版本目录，`up` 建的是 `r0`）、`node`，可选 `"pg":false`（不用 PG）、`"oss":true`（连真实的桶，用单独前缀 `selftest/nas-e2e`，会带上桶密钥）、`"local":true`（对照组：内容放节点本地盘）、`"pvc"`（换一个 PVC，`cut.sh` 用）。
- driver 里的临时 PG 是启动时从 npm 源现装的，所以 driver Pod 要能访问 `DSH_SERVE_NPM_REGISTRY`。
- `cut.sh` 收尾必须按「恢复转发 → 删被测 Pod → 删转发 Pod」的顺序（脚本自己会做）；被测 Pod 没删干净时它会保留转发 Pod 并提示人工处理，否则节点上会留下卡死的 hard 挂载。只适用于 NFS 协议的 NAS。
- 结束后 NAS 上的 `<子目录>/test/` 要自己删。

## 没有带过来的

- 原项目的业务行为题、带业务工具的假模型计划、业务网关自己的测试：各项目不同，由业务方按上面的格式自己加。
- 和旧平台的接口对比脚本在 `plugins/client-api/scripts/`，不在这里。
