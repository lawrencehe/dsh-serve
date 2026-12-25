# 用户经营数据

从会话库和监控流水提炼日活、会话数、提问数等，存进 PG，附看板页。独立服务，不是 dsh 插件。

- 设计、口径、表：[docs/DSH-Serve.md](../docs/DSH-Serve.md) 第十一节「用户经营数据」；部署：[deploy/usage/](../deploy/usage/README.md)。
- 改完跑 `npm run check`（类型检查、单元测试、构建、`lib/` 一致性）；目标域题目 `node tests/e2e/usage.mjs`（在仓库根目录，要 `DSH_SERVE_TEST_PG_URL`）。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_SERVE_SESSION_PG_HOST` / `_PORT` / `_DATABASE` | 必填 / 5432 / `dsh_serve` | 会话库 |
| `DSH_SERVE_USAGE_PG_USER` / `_PASSWORD` | 必填 | 单独的账号 |
| `DSH_SERVE_USAGE_SCHEMA` | `dsh_usage` | 统计表放在哪个 schema |
| `DSH_SERVE_USAGE_LOG_ROOT` | 必填 | 下面每个子目录是一个实例的日志目录，目录名就是实例名 |
| `DSH_SERVE_PROXY_KEY` | 必填 | 登录代理的信任头 |
| `DSH_SERVE_USAGE_EXCLUDE_PREFIXES` | 空 | 这些前缀开头的用户不统计，逗号分开，区分大小写 |
| `DSH_SERVE_USAGE_BIZ_RULES` | 空 | `[{"name":"业务名","prefixes":["工具名前缀"]}]` |
| `DSH_SERVE_USAGE_ROUTE` / `_HOST` / `_PORT` | `/usage` / `0.0.0.0` / 8080 | |
| `DSH_SERVE_USAGE_INTERVAL_MINUTES` / `_RECALC_DAYS` | 60 / 3 | 多久统计一次、每次重算最近几天 |
| `DSH_SERVE_USAGE_PAIR_SECONDS` / `_PAIR_WARN_RATIO` | 10 / 0.9 | 提问和流水的配对时间窗；低于这个配对率时页面提示不完整 |
