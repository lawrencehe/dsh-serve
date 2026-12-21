# @dsh-serve/dsh-plugin-session-postgres

把 dsh 的会话（聊天记录）存进 PostgreSQL，替换自带的 JSONL 会话后端（`session-persistence-jsonl`）。业务插件、client-api、工作台都不用改：它们用的仍是 `ctx.sessionPersistence`。

**不管的**：附件、工作区文件、`storages/`（工作区登记表、投影缓存），仍在原处。client-api 的会话索引由 client-api 0.7.0 起自己存 PG，用同一组环境变量，**两个插件要一起装**。

## 开关

| 环境变量 | 说明 |
| --- | --- |
| `DSH_SERVE_SESSION_PG_HOST` | **总开关**：设了就用 PG，没设就照旧用 JSONL（只装插件不影响现状） |
| `DSH_SERVE_SESSION_PG_PORT` / `_DATABASE` / `_USER` | 默认 `5432` / `dsh_serve` / 无 |
| `DSH_SERVE_SESSION_PG_PASSWORD` | 口令。名字里的 `PASSWORD` 不能去掉：dsh 靠它判断起 shell 时要滤掉哪些变量 |
| `DSH_SERVE_SESSION_PG_IMPORT=1` | 启动时把 `$DSH_HOME/sessions` 里 PG 还没有的会话搬进来。只读旧文件，可重复跑 |

库要先建好，表由插件自动建。其他参数（连接池、超时、攒批时长等）见 `src/index.ts` 的 `Config`。

**退回 JSONL**：去掉 `DSH_SERVE_SESSION_PG_HOST` 重启。切到 PG 之后的新会话和新消息**不会**回到 JSONL，目前没有反向导出。

## 表

- `sessions`：每会话一行。`workspace` 是工作目录（按用户查会话用它），`header` 是会话头原文，`event_count` 是条数，`writer` 是当前写入者。
- `session_events`：每事件一行，主键 `(session_id, seq)`，`data` 是 JSON 原文。用 `text` 不用 `jsonb`：`jsonb` 会重排键，内容里有 NUL 字符时会拒绝写入。

## 出问题时的表现

| 情况 | 表现 |
| --- | --- |
| 启动时连不上库、口令没配 | dsh 照常启动，后台一直重试；新建、打开会话先等 `startupGraceMs`（20 秒），之后明确报错。**不会退化成只存内存**。库恢复后不用重启 |
| 运行中库断了 | 这一轮对话报错（dsh 每次调模型前都要确认已落库）；恢复后下一问继续，已缓冲的事件会补上 |
| 提交成功但没收到结果 | 重试时核对已写内容，只补剩下的，不重复 |
| 两个容器打开同一个会话 | 后打开的生效，先打开的再写会得到 `SessionOwnershipLostError`。所以同一用户仍要固定到一个容器 |
| dsh 升级改了会话格式 | 旧格式的会话打不开、列表里跳过并告警，数据不动。**升级 dsh 前要先补格式迁移** |

## 测试

```bash
docker run -d --rm --name pg-test -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:18
export DSH_SERVE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:55432/postgres
npm test                                   # 上游契约测试 + PG 故障用例；没设上面的变量时跳过
DSH_BIN=$(command -v dsh) node scripts/e2e.mjs           # 真实 dsh + 假模型
DSH_BIN=$(command -v dsh) node scripts/e2e.mjs --bench   # 和 JSONL 比耗时
```

升级 dsh 时：从新 tag 重新拷 `tests/upstream/`，跑全部测试。

## 已知限制

- `list()` 一次取出全部会话头，没有分页（dsh 接口如此）。
- 没有删除、保留期：dsh 的会话接口不提供删除。
