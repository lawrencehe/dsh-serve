# dsh 插件 proxy-auth：信任前面的登录代理

让 dsh 信任它前面的账号密码登录代理（`deploy/web-auth/`），取代逐人发启动 token 链接。部署用，不含业务能力。

- 注册一个 `connection.authentication` 提供方：请求头 `X-DSH-Serve-Proxy-Auth` 的值等于环境变量 `DSH_SERVE_PROXY_KEY`，就认证为 **owner**（和用启动 token 登录的浏览器同一权限）。比较用定长时间的方式，不泄露长度以外的信息。
- 这个 key 只在登录代理和 dsh 容器里有：集群里其他 Pod 直连 dsh 的 Service，不带它或带错都是 401。代理转发时会先删掉客户端自带的 `X-DSH-Serve-*` 头，所以从公网伪造不了。
- **key 没配或短于 32 字符时插件不注册**（只打一条告警），dsh 照旧只认自己的 token Cookie。这时经登录代理进来的请求会全部 401：登录成功却进不了工作台，先查这个。
- 不改 dsh 源码，只用扩展点。dsh 自己的启动 token 登录照旧可用，留作应急。
- 它只管「是不是登录代理转来的」，不分账号：所有账号都是 owner。登录的是谁在另一个头 `X-DSH-Serve-User` 里，dsh 不用它，运维日志插件 ops-log 会记下来。

## 配置

默认值在 `cordis.patch.yml`，一般不用改：

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `keyEnv` | `DSH_SERVE_PROXY_KEY` | 放 key 的环境变量名。名字里带 `KEY`，dsh 起 shell 等子进程时会把它滤掉 |
| `header` | `x-dsh-serve-proxy-auth` | 信任头的名字；改了要同步改登录代理 `deploy/web-auth/proxy.mjs` |

key 的值在部署的密钥文件里（`DSH_SERVE_PROXY_KEY`），`deploy/web-auth/users.sh apply` 把它写进登录代理的 Secret（键 `PROXY_KEY`），dsh 的清单从同一个 Secret 注入成环境变量，两边永远一致。换 key 后代理和 dsh 容器都要重启（环境变量只在启动时读）。

## 安装

和其他插件一样从仓库按提交号安装（见 `deploy/README.md`「插件」）：

```bash
kubectl -n <命名空间> exec deploy/<Deployment 名> -c dsh -- sh -c 'cd /tmp && dsh plugin --profile web add "<仓库地址>#<40 位提交号>&path:/plugins/proxy-auth"'
kubectl -n <命名空间> rollout restart deploy/<Deployment 名>
```

装好后在 dsh 的日志里应当有 `dsh-serve-proxy-auth: 已信任登录代理`。先装插件、再把 Ingress 的后端切到登录代理；顺序反了，切换后到装好之前所有人都进不去。

## 验证

| 项 | 预期 |
| --- | --- |
| 集群内直连 dsh Service，不带头 / 带错的头 | 401 / 401 |
| 经登录代理登录后打开工作台、`/api/remote.mux` WebSocket | 200、101 |

`deploy/acceptance/selftest/upload-selftest.mjs` 等在容器里跑的自测也是靠这个头过鉴权的，它们能跑通就说明插件在生效。
