#!/usr/bin/env bash
# 打印 dsh 当前的启动 token 登录链接。前面有账号密码登录代理时只作应急（代理坏了、要绕开代理时）；
# 没有登录代理时，新设备 / 新浏览器首次登录用它：打开一次就换成长期有效的 Cookie，之后不用再带 token。
# 启动 token 每次 Pod 启动都会换，所以每次现取，不要存。链接等于操作权限（含 shell），不要贴到群里。
#
# token 是每个实例各自的；默认取 0 号实例（登录代理也固定连它），别的实例用环境变量 INSTANCE=<Pod 名>。
#
# 用法：deploy/login-url.sh            # 公网链接
#       deploy/login-url.sh --local    # 换成 port-forward 用的 http://localhost:<端口>/?token=…
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_PORT
POD="${INSTANCE:-$DSH_SERVE_DEPLOY-0}"

url="$(K logs "$POD" -c dsh 2>/dev/null | grep -o 'https\?://[^ ]*?token=[^ ]*' | tail -1 || true)"
if [ -z "$url" ]; then
  echo "没在 $DSH_SERVE_NAMESPACE/$POD 的日志里找到登录链接：Pod 可能还没启动完（看 kubectl -n $DSH_SERVE_NAMESPACE get pods），或日志已经滚掉" >&2
  exit 1
fi
if [ "${1:-}" = "--local" ]; then
  echo "http://localhost:$DSH_SERVE_PORT/?token=${url##*token=}"
  # /api 只信任 DSH_TRUSTED_HOSTS 里列的 authority，清单里只列了 localhost:<dsh 端口>，所以本地端口不能换
  echo "（先跑 kubectl -n $DSH_SERVE_NAMESPACE port-forward pod/$POD $DSH_SERVE_PORT，本地端口必须是 $DSH_SERVE_PORT）" >&2
else
  echo "$url"
fi
