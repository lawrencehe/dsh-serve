# 用户路由组件：部署和管理

设计、行为约定、配置项、题目都在 [docs/DSH-Serve.md](../../docs/DSH-Serve.md) 第十六节「用户路由」，这里只写怎么部署和怎么用管理脚本。源码在 [router/](../../router/)。

**验证程度**：路由组件本身过了单元测试和目标域题目 R01～R20、L04～L07、C01、C03（`tests/e2e/router.mjs`，两个真实 dsh 实例 + 两个路由副本 + 测试库，进 CI）。镜像按本目录的 `Dockerfile` 构建、在一个项目的集群上部署并接过流量（单实例，2 副本；固定地址表和实例地址模板都用过）；两个实例在测试环境的集群上验证过，见 docs/DSH-Serve.md 第十六节。`render.sh` 渲染出的清单本身**未验证**：那次用的是按模板手工展开的清单；第一次用渲染出的清单时逐步核对，卡住的地方改完提回来。

| 文件 | 作用 |
| --- | --- |
| `Dockerfile` | 路由组件的镜像（Node 24 slim + 编译产物 + `pg`），构建上下文是仓库根目录 |
| `k8s.yaml.tpl` | Service + Deployment（2 副本），由 `deploy/render.sh` 渲染 |
| `route.sh` | 路由表管理：列实例和人数、开关实例、查用户在哪、迁移用户、回填 |

## 部署

命令按模板写，渲染出的清单还没有直接用过（见上），第一次用时逐步核对。

```bash
# 1. env 里填「用户路由」一节（见 deploy/env.example）
# 2. 镜像
docker build -f deploy/router/Dockerfile -t "$DSH_SERVE_ROUTER_IMAGE" . && docker push "$DSH_SERVE_ROUTER_IMAGE"
# 3. 渲染、apply（Bearer key 和库口令用 dsh 容器已有的两个 Secret，不另建）
deploy/render.sh && kubectl apply -f deploy/out/router/k8s.yaml
# 4. 登记实例、回填老用户（必须在业务网关切过来之前做，否则以后开第二个实例时老用户会被当成新用户）
deploy/router/route.sh add <实例名>
deploy/router/route.sh backfill <实例名>
deploy/router/route.sh list
# 5. 业务网关的 client-api 地址改成 http://<路由组件 Service>.<命名空间>.svc.cluster.local/v1
```

实例地址默认用模板 `DSH_SERVE_ROUTER_INSTANCE_URL=http://{instance}.<dsh 名>-headless.<命名空间>.svc.cluster.local:<端口>`，实例名就是 Pod 名（`<dsh 名>-0` 起），单实例时也一样。实例不是本仓库的 StatefulSet 部署的，用固定地址表 `DSH_SERVE_ROUTER_INSTANCE_URLS`（优先于模板）。给实例改名：先在固定地址表里把新旧名字都写上（指向同一个实例）、重启路由组件，再 `route.sh rename <旧名> <新名>`，确认日志里没有请求再走旧名字后去掉旧的；从 Deployment 换成 StatefulSet 的完整步骤见 [../README.md](../README.md)「实例和 StatefulSet」。

回退：网关地址改回 dsh 的 Service。路由表留着不影响。

## 管理脚本

默认 `kubectl exec` 进路由组件的 Deployment 执行（用 Pod 里的库连接）；第一个参数写 `--local` 则在本机执行（先在 `router/` 里 `npm ci`，库连接取当前环境变量）。任何命令加 `--json` 输出 JSON。

| 命令 | 做什么 |
| --- | --- |
| `list` | 各实例的状态、容量、活跃人数（最近 `DSH_SERVE_ROUTER_ACTIVE_DAYS` 天）、登记人数，容量是否已到预警线，以及正在迁移的用户和已持续时长 |
| `add <实例> [--capacity N] [--state S]` | 登记实例，默认 `open`、容量 200 |
| `open` / `close` / `drain <实例>` | `open` 接新用户；`closed` 不接新用户（老用户照常）；`draining` 表示正在清空，同样不接新用户 |
| `capacity <实例> <N>` | 改建议用户数 |
| `remove <实例>` | 删登记；上面还有用户时拒绝 |
| `rename <旧名> <新名>` | 实例改名：登记和上面的用户一起换成新名字，状态、容量不变；新名字已被占用时拒绝。改名前路由组件的实例地址要新旧名字都认得（见下） |
| `where <用户>` | 查用户在哪个实例、最近一次请求时间 |
| `move <用户> <实例> [--drain 秒]` | 迁移：置 `moving`（期间该用户的请求返回 503）→ 等「缓存秒数 + `--drain`」→ 改实例、置回 `active`。`--drain` 默认 300 秒，等原实例上正在进行的回答结束；中途 Ctrl-C 会置回 `active`、不迁；**`kubectl` 断线不会取消**，容器里的 `move` 会照常迁完，要取消就另外执行 `cancel-move` |
| `cancel-move <用户>` | 取消迁移、置回 `active`：正在等待的 `move` 会报错退出、不迁；`move` 被强杀后卡在 `moving` 的也用它恢复。没有在迁移时报错 |
| `backfill <实例>` | 把 `client_api_conversations` 里已有、还没有路由的用户登记到该实例，可以重复跑 |

**加实例、减实例**的完整步骤见 [../README.md](../README.md)「加实例、减实例」。

把用户迁回最近处理过他会话的实例可以直接续聊（要求 client-api 0.9.0、session-postgres 0.2.0 以上，且每个实例的 `DSH_SERVE_INSTANCE` 不同），见 docs/DSH-Serve.md 第八节「写入权租约」。

**迁移前先看 `list`**：有人停在 `moving` 而没有 `move` 在跑，先 `cancel-move`；路由组件日志里有 `store_down`、还没 `store_up` 时不要执行 `move`。
