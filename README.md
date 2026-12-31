# DSH Serve

把 DeepSeek Harness（dsh）由「装在自己电脑上的个人工作台」改造成**可以服务多用户的 agent 平台**的通用部分：接入层、存储外置、登录、日志、部署和测试。不含任何具体业务；业务方只需要写自己的入口 preset 插件和业务插件。

基于 DeepSeek Harness 构建，不改 dsh 源码，全部用插件和部署配置实现。

**完整说明只有一份：[docs/DSH-Serve.md](docs/DSH-Serve.md)**（架构、每一部分的设计、从零搭建步骤、约束、容量、坑）。把这份文档交给新项目就能照着搭。`plugins/` 下的插件统称**服务化插件**，各项目自己写的统称**业务插件**。

| 目录 | 内容 |
| --- | --- |
| `plugins/client-api` | 接入层：对话、会话、消息、上传、组件事件接口，按用户隔离 |
| `plugins/session-postgres` | 会话存 PostgreSQL，替换 dsh 自带的文件后端 |
| `plugins/attachment-oss` | 附件存对象存储，本地只做缓存 |
| `plugins/component-debug` | 联调工具：在 dsh 网页端显示组件事件 |
| `plugins/proxy-auth` | 让 dsh 信任前置的账号密码登录代理 |
| `plugins/ops-log` | 运维日志落盘；给业务插件提供写日志的接口（业务日志） |
| `plugins/metrics` | 监控流水：每次模型调用、工具调用、每轮回答、进程采样，附查询接口和页面 |
| `plugins/plugin-pack` | 插件离线包：把一个环境里装好的插件打成包，在不能联网的环境上传、安装、退回，附页面 |
| `plugins/portal` | 工作台左侧栏的「平台页面」入口：列出各插件和独立服务的子页面 |
| `router/` | 用户路由组件：独立服务（不是插件），多个 dsh 实例时按 `X-User-Id` 把请求转给该用户所在的实例 |
| `usage/` | 用户经营数据：独立服务（不是插件），统计日活、会话数、提问数等，附看板页 |
| `deploy/` | 镜像、K8S 清单模板、NAS、登录代理、插件版本脚本；`deploy/router/` 是路由组件的镜像、清单和管理脚本；`deploy/compose/` 是单主机部署（docker compose + 离线包） |
| `tests/` | 服务化插件和路由组件的目标域题目（真实 dsh + 假模型，进 CI） |
| `deploy/acceptance/` | 装到具体项目之后的验收脚本，参考实现，未验证 |
| `scripts/` | 仓库统一检查、安装冒烟（业务插件仓库可直接复用） |

```bash
npm ci && node scripts/check.mjs        # 规范 + 各插件和路由组件的类型检查、测试、构建
DSH_BIN=$(command -v dsh) bash scripts/smoke-install.sh   # 用目标版本的 dsh 实际装一遍
```

目标 dsh 版本和安装顺序在 `package.json` 的 `dshServe` 字段。仓库必须是 SHA-1 格式（pnpm 只认 40 位提交号）。

多个项目共用：`main` 是公共基线；项目特有的改动放 `project/<项目名>` 分支，定期合入 `main` 的更新，能通用的改动提回 `main`。各项目按 40 位提交号安装，互不影响。
