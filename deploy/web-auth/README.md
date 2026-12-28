# dsh 工作台的账号密码登录

在 dsh 前面加一道账号密码登录，取代逐人发 dsh 启动 token 链接；不改 dsh 源码。所有账号**权限相同**：都是 dsh owner，能看全部会话、能用 shell。

| 组件 | 位置 | 作用 |
| --- | --- | --- |
| 登录代理 | `proxy.mjs`、`k8s.yaml.tpl` | Deployment + ClusterIP Service，Ingress 的后端。登录页 `/_auth/login`、退出 `/_auth/logout`、健康检查 `/_auth/healthz`；登录后把请求（含 WebSocket、SSE）原样转给 dsh 的 0 号实例（经 Headless Service，不走公共 Service：多实例时那样会随机落到不同实例），加信任头 `X-DSH-Serve-Proxy-Auth` 和 `X-DSH-Serve-User`，删掉客户端自带的 `X-DSH-Serve-*`；公网 `/v1/` 一律 403。用 dsh 镜像里的 node 跑，代码经 ConfigMap `<登录代理名>-code` 挂入，无第三方依赖 |
| dsh 插件 `proxy-auth` | 仓库 `plugins/proxy-auth/` | 请求头 `X-DSH-Serve-Proxy-Auth` 等于环境变量 `DSH_SERVE_PROXY_KEY` 就认证为 owner。dsh 自己的 token 登录照旧可用，只作应急 |
| 账号 | `users.sh`，账号表路径是环境文件的 `DSH_SERVE_WEB_USERS_CSV` | 明文密码只在账号表；同步时生成 scrypt 哈希，和两个 key 一起写进 Secret `<登录代理名>`（`PROXY_KEY` / `SESSION_KEY` / `users.json`） |
| 两个 key | 密钥文件的 `DSH_SERVE_PROXY_KEY`、`DSH_SERVE_WEB_SESSION_KEY`（都至少 32 字符） | 前者是代理 → dsh 的信任头（也注入 dsh 容器），后者签登录 Cookie |

`<登录代理名>` 是环境文件的 `DSH_SERVE_WEB_AUTH_DEPLOY`，下面命令里的 `<命名空间>`、`<dsh 名>` 同理。

## 日常

```bash
deploy/web-auth/users.sh add zhangsan 产品   # 开账号：随机密码打印一次，约 1 分钟内可登录
deploy/web-auth/users.sh del zhangsan        # 停账号：已登录的浏览器下次请求即 401 / 回登录页
deploy/web-auth/users.sh reset zhangsan      # 重置密码
deploy/web-auth/users.sh show zhangsan       # 查密码（转交本人）
deploy/web-auth/users.sh list
kubectl -n <命名空间> logs deploy/<登录代理名> | grep login   # 谁什么时候登录过、失败记录
```

账号表含明文密码，是唯一存放处：放在私有的地方（默认在 `deploy/users.csv`，已被 `.gitignore` 排除），丢了只能逐个 `reset`。

- 登录 Cookie 默认带 `Secure`（浏览器只在 HTTPS 下发送）。入口只有 HTTP 时给代理加环境变量 `COOKIE_SECURE=0`，否则浏览器登录后又回到登录页；明文 HTTP 下口令和 Cookie 都能被抓包，有了 HTTPS 要去掉。K8S 清单模板没有带这一项（Ingress 一般是 HTTPS）。
- 登录 Cookie 有效期是环境文件的 `DSH_SERVE_WEB_AUTH_SESSION_DAYS`，HMAC 签名、无服务端状态：代理或 dsh 重启都不掉线。换 `DSH_SERVE_WEB_SESSION_KEY` 后 `users.sh apply` 再重启代理 = 所有人重新登录。
- 账号文件每 15 秒重读；K8S 把 Secret 同步进 Pod 约需 1 分钟。增删账号不用重启任何 Pod。
- 同一 IP 15 分钟内登录失败 10 次后暂时拒绝（429）。
- 用的是网页表单，不是浏览器弹框：Basic 认证在一些 App 的内置浏览器里不弹框。

## 部署 / 改动

首次部署顺序：

1. 密钥文件里填两个 key；`users.sh add` 建首个账号（同时建 Secret）。
2. 建代码 ConfigMap，应用渲染好的清单：

   ```bash
   kubectl -n <命名空间> create configmap <登录代理名>-code --from-file=proxy.mjs=deploy/web-auth/proxy.mjs
   kubectl apply -f deploy/out/web-auth/k8s.yaml
   ```
3. dsh 容器里装 `proxy-auth` 插件（和其他插件一样从仓库装）；dsh 的清单已经带 `DSH_SERVE_PROXY_KEY`。
4. 应用 `deploy/out/ingress.yaml`（后端是登录代理）。

```bash
# 改了 proxy.mjs：
kubectl -n <命名空间> create configmap <登录代理名>-code --from-file=proxy.mjs=deploy/web-auth/proxy.mjs --dry-run=client -o yaml | kubectl apply -f -
kubectl -n <命名空间> rollout restart deploy/<登录代理名>     # 滚动重启，不断线
# 改了 k8s.yaml.tpl 或相关参数：deploy/render.sh 后 kubectl apply -f deploy/out/web-auth/k8s.yaml
# 换 key（先改密钥文件）：users.sh apply，再重启代理和 dsh 容器（dsh 的环境变量只在启动时读）
kubectl -n <命名空间> rollout restart deploy/<登录代理名> sts/<dsh 名>
```

**回滚**：`ingress.yaml.tpl` 的后端改成 dsh 的 Service 再渲染、apply，即回到 token 链接登录；插件和代理留着不影响。

## 部署后验证

| 项 | 预期 |
| --- | --- |
| 公网未登录打开 `/` | 302 到 `/_auth/login` |
| 公网 `/v1/parameters` | 403 |
| 登录后 `/`、`/api/remote.mux` WebSocket | 200、101 |
| 集群内直连 dsh Service：不带头 / 伪造头 | 401 / 401 |
| 业务网关经 Service 调 `/v1/parameters`（带 key） | 200 |
| 密码错 / 账号不存在 / 篡改 Cookie / 删除账号后旧 Cookie / 连续失败 | 401 / 401 / 401 / 401 / 429；`next=//外站` 被改成 `/` |

前两项 `deploy/acceptance/regression` 的 A01 会自动查。

## 限制

- 所有账号都是 dsh owner，dsh 分不出是谁、工作台里的会话不按人隔离：dsh 默认按单用户设计。要知道谁做了什么，看代理日志和运维日志插件 ops-log 的 `request` 记录（带登录账号）。按人隔离要么每人一个实例，要么用 dsh 的 `remote-access` 按工作区授权（没有实测过）。
- 防伪造靠信任头的值保密：它只在代理和 dsh 容器里，集群里其他 Pod 连 dsh Service 不带它一律 401。要在网络层隔离还得开 NetworkPolicy。
- 监控页选实例、经营看板是可选的：环境文件填 `DSH_SERVE_WEB_AUTH_INSTANCES`、`DSH_SERVE_WEB_AUTH_USAGE_UPSTREAM`，留空就没有。只放行监控页和看板，只能 GET，规则见 docs/DSH-Serve.md 第十一节；题目 `tests/e2e/web-auth.mjs`。
- client-api 的路由前缀改了（默认 `/v1`）要同步改 `k8s.yaml.tpl` 里的 `BLOCKED_PREFIXES`。
