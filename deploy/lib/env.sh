# 所有部署和测试脚本共用的环境加载：source 这一个文件，不要在各脚本里另写默认值。
#   环境文件：deploy/env（照 env.example 填），可用环境变量 DSH_SERVE_ENV 换成别的路径；
#   密钥文件：环境文件同目录的 secrets.env（照 secrets.env.example 填），可用 DSH_SERVE_SECRETS_ENV 换路径；没有就跳过，
#             这时密钥要由调用方事先 export。渲染清单不需要密钥文件。
# 用法（脚本开头）：
#   HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; . "$HERE/lib/env.sh"; need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY
# 仓库根目录按本文件的位置推算，不写死绝对路径。
DSH_SERVE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DSH_SERVE_ENV="${DSH_SERVE_ENV:-$DSH_SERVE_ROOT/deploy/env}"
if [ ! -f "$DSH_SERVE_ENV" ]; then
  echo "找不到环境文件 $DSH_SERVE_ENV：复制 deploy/env.example 为 deploy/env 并填好，或用 DSH_SERVE_ENV 指定路径" >&2
  return 1 2>/dev/null || exit 1
fi
DSH_SERVE_ENV="$(cd "$(dirname "$DSH_SERVE_ENV")" && pwd)/$(basename "$DSH_SERVE_ENV")"
DSH_SERVE_SECRETS_ENV="${DSH_SERVE_SECRETS_ENV:-$(dirname "$DSH_SERVE_ENV")/secrets.env}"
export DSH_SERVE_ROOT DSH_SERVE_ENV DSH_SERVE_SECRETS_ENV
set -a
# shellcheck disable=SC1090
. "$DSH_SERVE_ENV"
# shellcheck disable=SC1090
if [ -f "$DSH_SERVE_SECRETS_ENV" ]; then . "$DSH_SERVE_SECRETS_ENV"; fi
set +a

# need 变量名…：缺任何一个（未设置或为空）就报错退出，报出全部缺的
need() {
  local v missing=""
  for v in "$@"; do [ -n "${!v:-}" ] || missing="$missing $v"; done
  [ -z "$missing" ] || { echo "缺少参数：$missing（在 $DSH_SERVE_ENV 或 $DSH_SERVE_SECRETS_ENV 里填）" >&2; exit 1; }
}
die() { echo "$*" >&2; exit 1; }
# 环境文件里的相对路径按环境文件所在目录算
rel() { case "$1" in /*) printf '%s\n' "$1" ;; *) printf '%s\n' "$(dirname "$DSH_SERVE_ENV")/$1" ;; esac; }
# 带命名空间的 kubectl
K() { need DSH_SERVE_NAMESPACE; kubectl -n "$DSH_SERVE_NAMESPACE" "$@"; }
