#!/usr/bin/env bash
# 用户路由表管理：列实例和人数、开关实例、查用户在哪、迁移用户、回填。实际执行的是路由组件镜像里的 lib/admin.js。
#   route.sh list                                 实例、状态、容量、活跃人数（最近 DSH_SERVE_ROUTER_ACTIVE_DAYS 天）、登记人数、容量预警、正在迁移的用户
#   route.sh add <实例> [--capacity N] [--state open|closed|draining]
#   route.sh open|close|drain <实例>
#   route.sh capacity <实例> <N>
#   route.sh remove <实例>                        上面还有用户时拒绝
#   route.sh rename <旧名> <新名>                 实例改名：登记和上面的用户一起换成新名字；路由组件的实例地址要先认得新名字
#   route.sh where <用户>
#   route.sh move <用户> <实例> [--drain 秒]      默认等 缓存秒数 + 300 秒；期间该用户的请求返回 503 user_migrating；Ctrl-C 会置回原样；kubectl 断线不会取消，会照常迁完
#   route.sh cancel-move <用户>                   取消迁移、置回 active；正在等待的 move 会报错退出
#   route.sh backfill <实例>                      首次上线前：client_api_conversations 里已有的用户全部登记到该实例
#   任何命令加 --json 输出 JSON
#
# 默认在集群里跑：kubectl exec 进路由组件的 Deployment（读 deploy/env 的 DSH_SERVE_NAMESPACE、DSH_SERVE_ROUTER_DEPLOY），
# 用的是 Pod 里的库连接和缓存秒数。
# 第一个参数写 --local：在本机跑 router/lib/admin.js（先在 router/ 里 npm ci），库连接取当前环境变量
# DSH_SERVE_SESSION_PG_HOST / _PORT / _DATABASE / _USER / _PASSWORD，以及 DSH_SERVE_ROUTER_CACHE_SECONDS 等。题目用这种方式。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
if [ "${1:-}" = "--local" ]; then
  shift
  [ -d "$ROOT/router/node_modules/pg" ] || { echo "本机模式要先在 router/ 里 npm ci" >&2; exit 1; }
  exec node "$ROOT/router/lib/admin.js" "$@"
fi
# shellcheck source=../lib/env.sh
. "$HERE/../lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_ROUTER_DEPLOY
TTY=""; [ -t 0 ] && TTY="-t"   # move 等待时要能 Ctrl-C（中断后自动置回 active）
# shellcheck disable=SC2086
exec kubectl -n "$DSH_SERVE_NAMESPACE" exec -i $TTY "deploy/$DSH_SERVE_ROUTER_DEPLOY" -c router -- node /app/lib/admin.js "$@"
