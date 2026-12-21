# 用户路由组件

独立服务（不是 dsh 插件）：校验 Bearer key，按请求头 `X-User-Id` 查路由表，把 `/v1` 请求原样转给该用户所在的 dsh 实例。Node.js 24 + TypeScript，只用 Node 自带的 `http` 和 `pg`。

设计、行为约定、配置项、题目：[docs/DSH-Serve.md](../docs/DSH-Serve.md) 第十六节「用户路由」。部署和管理脚本：[deploy/router/](../deploy/router/README.md)。

| 文件 | 内容 |
| --- | --- |
| `src/server.ts` | 入口：读配置、起服务、处理 SIGTERM |
| `src/router.ts` | 鉴权、查路由、分配、转发、健康检查、容量告警、停止时等在途请求 |
| `src/store.ts` | 路由表（PG）：建表、查、分配、管理操作 |
| `src/logic.ts` | 不碰网络和库的部分：Bearer 比较、用户头校验、容量判断、缓存、转发头过滤 |
| `src/config.ts` | 环境变量 |
| `src/admin.ts` | 管理命令，`deploy/router/route.sh` 调它 |
| `lib/` | 构建产物，提交进仓库（镜像和 `route.sh --local` 直接用）；改 `src/` 后 `npm run build` |

```bash
npm ci && npm run check        # 类型检查 + 单元测试 + 构建 + lib/ 一致性（node scripts/check.mjs 也会跑）
```
