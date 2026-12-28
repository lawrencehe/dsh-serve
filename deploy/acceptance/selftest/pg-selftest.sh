#!/usr/bin/env bash
# 会话库自测：在新平台部署好 DSH Serve 和 PG 之后，用它确认会话真的写进 PG、也真的从 PG 读。
# 做法：建会话 → 查 PG → 改 PG → 重启 dsh → 看会话跟着变。题目在同目录 pg-selftest.mjs，两种部署用同一份。
#   单主机：sudo ./pg-selftest.sh [--restart]                       安装目录不是 /opt/dsh-serve 时设 DSH_SERVE_HOME
#   K8S   ：./pg-selftest.sh --k8s <命名空间> <StatefulSet 名> [--restart]    要有 kubectl；只支持 1 个副本
# 不带 --restart 只跑不重启的部分（P 开头的题）；带上跑全部，会重启一次 dsh（正在生成的回答会断），最近 5 分钟有别人在用就不重启。
# 会调真实模型（约 8 问），所以要先配好模型。退出码：0 全过，1 有没过的，2 用法不对，3 有人在用、没重启
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; H="${DSH_SERVE_HOME:-/opt/dsh-serve}"
RESTART=0; NS=""; STS=""
while [ $# -gt 0 ]; do case "$1" in
  --restart) RESTART=1; shift ;;
  --k8s) NS=${2:?--k8s 缺命名空间}; STS=${3:?--k8s 缺 StatefulSet 名}; shift 3 ;;
  *) sed -n 2,8p "$0"; exit 2 ;;
esac; done

if [ -n "$NS" ]; then
  n=$(kubectl -n "$NS" get "sts/$STS" -o 'jsonpath={.spec.replicas}')
  [ "$n" = 1 ] || { echo "$STS 有 $n 个副本：题目直连一个实例，多副本下结果不可靠，不跑" >&2; exit 2; }
  in_dsh() { kubectl -n "$NS" exec -i "sts/$STS" -c dsh -- "$@"; }
  restart() { kubectl -n "$NS" rollout restart "sts/$STS" && kubectl -n "$NS" rollout status "sts/$STS" --timeout=300s; }
else
  [ -f "$H/env" ] || { echo "$H 里没有装过（没有 env）：用 DSH_SERVE_HOME 指到安装目录，K8S 用 --k8s" >&2; exit 2; }
  if docker compose version >/dev/null 2>&1; then C=(docker compose); else C=("$H/bin/docker-compose"); fi
  dc() { "${C[@]}" -f "$H/app/compose/docker-compose.yml" --env-file "$H/env" --env-file "$H/secrets.env" "$@"; }
  in_dsh() { dc exec -T dsh "$@"; }
  restart() {
    dc restart dsh >/dev/null 2>&1
    for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q dsh)")" = healthy ] && return 0; sleep 2; done
    echo "2 分钟内没有就绪"; return 1
  }
fi
run() { in_dsh env PHASE="$1" STATE="${2:-}" node --input-type=module - < "$HERE/pg-selftest.mjs"; }

rc=0; OUT=$(run before) || rc=1
echo "$OUT" | grep -v '^STATE ' || true
STATE=$(echo "$OUT" | sed -n 's/^STATE //p')
[ -n "$STATE" ] || { echo "没跑完，停在上面这一题"; exit 1; }
if [ "$RESTART" = 1 ]; then
  busy=0; run busy || busy=$?
  if [ "$busy" != 0 ]; then echo "不重启，先清理。等没人用的时候再跑"; run clean "$STATE" || true; exit 3; fi
  echo "== 重启 dsh"; restart || { echo "FAIL  重启后没有恢复"; exit 1; }
  run after "$STATE" || rc=1
else
  run clean "$STATE" || rc=1; echo "没带 --restart：重启之后的题没跑"
fi
if [ "$rc" = 0 ]; then echo "会话库自测：跑过的题全部通过"; else echo "会话库自测：有没过的题"; fi
exit $rc
