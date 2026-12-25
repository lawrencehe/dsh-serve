#!/usr/bin/env bash
# 把 deploy/ 下的 *.yaml.tpl 用环境文件里的参数渲染到 deploy/out/（目录结构不变，去掉 .tpl）。
#   render.sh              渲染全部
#   render.sh --out <目录>  渲染到别的目录
# 模板里用到的变量只要有一个没设置或为空就报错、不产出任何文件：空值渲染出来的清单能 apply 成功，但会悄悄关掉功能或挂错目录。
# 只替换模板里出现的 ${DSH_SERVE_*} 变量，别的 $ 原样保留。渲染不需要密钥文件。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
OUT="$HERE/out"
while [ $# -gt 0 ]; do case "$1" in --out) OUT=${2:?--out 缺目录}; shift 2 ;; *) die "不认识的参数 $1" ;; esac; done
command -v envsubst >/dev/null || die "缺 envsubst（Debian / Ubuntu：apt install gettext-base；macOS：brew install gettext）"
# 允许为空串的变量：值本身就是「不用这项功能」
ALLOW_EMPTY=" DSH_SERVE_AGENT_PRESET DSH_SERVE_ROUTER_INSTANCE_URL DSH_SERVE_ROUTER_INSTANCE_URLS DSH_SERVE_WEB_AUTH_INSTANCES DSH_SERVE_WEB_AUTH_USAGE_UPSTREAM DSH_SERVE_USAGE_EXCLUDE_PREFIXES "

mapfile -t TPLS < <(cd "$HERE" && find . -name '*.yaml.tpl' -not -path './out/*' | sort)
[ ${#TPLS[@]} -gt 0 ] || die "没有找到模板"
missing=""
for t in "${TPLS[@]}"; do
  for v in $(grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*\}' "$HERE/$t" | tr -d '${}' | sort -u); do
    if [ -z "${!v+set}" ]; then missing="$missing $v"
    elif [ -z "${!v}" ] && [[ "$ALLOW_EMPTY" != *" $v "* ]]; then missing="$missing $v"; fi
  done
done
if [ -n "$missing" ]; then
  echo "这些参数没设置或为空，没有渲染：" >&2; printf '  %s\n' $(printf '%s\n' $missing | sort -u) >&2
  echo "在 $DSH_SERVE_ENV 里填好再跑" >&2; exit 1
fi
# 占位没换掉的也拦住（照抄 env.example 没改）
bad=$(for t in "${TPLS[@]}"; do for v in $(grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*\}' "$HERE/$t" | tr -d '${}' | sort -u); do case "${!v}" in *'<'*'>'*) echo "$v" ;; esac; done; done | sort -u)
[ -z "$bad" ] || { echo "这些参数还是 env.example 里的占位（带尖括号）：" >&2; printf '  %s\n' $bad >&2; exit 1; }

for t in "${TPLS[@]}"; do
  dst="$OUT/${t#./}"; dst="${dst%.tpl}"; mkdir -p "$(dirname "$dst")"
  # 没有 ${DSH_SERVE_*} 的模板（如 acceptance/ 下用 __X__ 占位、由各自脚本替换的）grep 不命中，不能让 pipefail 把整个脚本停掉
  vars=$({ grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*\}' "$HERE/$t" || true; } | sort -u | tr '\n' ' ')
  envsubst "$vars" < "$HERE/$t" > "$dst.tmp"
  if grep -nE '\$\{[A-Za-z_][A-Za-z0-9_]*\}' "$dst.tmp" >&2; then rm -f "$dst.tmp"; die "$t 渲染后还有没替换的占位"; fi
  mv "$dst.tmp" "$dst"; echo "$dst"
done
