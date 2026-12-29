# 经营数据统计服务：部署

设计、口径、表在 [docs/DSH-Serve.md](../../docs/DSH-Serve.md) 第十一节「用户经营数据」，源码在 [usage/](../../usage/)。**未验证**：镜像和渲染出的清单还没在真实集群上部署过。

```bash
# 1. 库账号和 schema（用库的管理账号执行，口令自己生成）
#    CREATE ROLE dsh_usage LOGIN PASSWORD '…';
#    GRANT CONNECT ON DATABASE <库> TO dsh_usage;
#    CREATE SCHEMA dsh_usage;  GRANT USAGE, CREATE ON SCHEMA dsh_usage TO dsh_usage;
#    GRANT USAGE ON SCHEMA public TO dsh_usage;  GRANT SELECT ON client_api_conversations TO dsh_usage;
# 2. Secret
kubectl -n <命名空间> create secret generic <统计服务名> --from-literal=DSH_SERVE_USAGE_PG_PASSWORD=…
# 3. 镜像
docker build -f deploy/usage/Dockerfile -t "$DSH_SERVE_USAGE_IMAGE" . && docker push "$DSH_SERVE_USAGE_IMAGE"
# 4. 渲染、apply。启动后自动从最早的提问开始统计一遍，日志里出现 job_done 就是跑完了
deploy/render.sh && kubectl apply -f deploy/out/usage/k8s.yaml
kubectl -n <命名空间> logs deploy/<统计服务名>
# 5. 环境文件填 DSH_SERVE_WEB_AUTH_USAGE_UPSTREAM=<统计服务名>.<命名空间>.svc.cluster.local:80，更新登录代理（web-auth/README.md）
# 6. 登记到工作台的「平台页面」：部署方的 cordis.patch.yml 里给 dsh-serve-portal 的 links 加 /usage/（plugins/portal/README.md），重启 dsh
```

- 改了排除名单或业务归类：只影响最近几天，更早的要手动重算：`kubectl -n <命名空间> exec deploy/<统计服务名> -- node lib/recalc.js <起> <止>`。
- 加 dsh 实例：`volumeMounts` 照着加一行（只挂 `logs`，不要挂整个实例目录，里面有凭据）。
- 回退：删掉本清单的资源、登录代理去掉 `USAGE_UPSTREAM`。统计表留着不影响。
