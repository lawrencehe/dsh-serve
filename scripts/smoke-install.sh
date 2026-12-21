#!/usr/bin/env bash
# 安装冒烟：用目标版本的 dsh，在临时 DSH_HOME 里按 dshServe.installOrder 依次装每个插件，确认 dsh 接受并能解析出配置。
# 不调模型、不读任何密钥；用 env -i 只传必需变量，避免把本机环境变量带进 dsh。
#   bash scripts/smoke-install.sh                 用 PATH 里的 dsh
#   DSH_BIN=/path/to/dsh bash scripts/smoke-install.sh
# dsh 版本必须等于 package.json 的 dshServe.dshVersion。
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
dsh_bin=${DSH_BIN:-$(command -v dsh || true)}
[ -n "$dsh_bin" ] || { echo "找不到 dsh：npm install -g @deepseek-ai/dsh@<版本> 或设 DSH_BIN" >&2; exit 2; }
want=$(node -p "require('$repo/package.json').dshServe.dshVersion")
have=$("$dsh_bin" --version)
[ "$have" = "$want" ] || { echo "dsh 版本是 $have，目标是 $want" >&2; exit 2; }
order=$(node -p "require('$repo/package.json').dshServe.installOrder.join(' ')")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/pack" "$work/home" "$work/cwd"
run_dsh() {
  (cd "$work/cwd" && env -i PATH="$(dirname "$dsh_bin"):$(dirname "$(command -v node)"):/usr/bin:/bin" \
    HOME="$work/home" DSH_HOME="$work/home/dsh" LANG=C.UTF-8 "$dsh_bin" "$@")
}

for dir in $order; do
  archive=$(cd "$repo/plugins/$dir" && npm pack --silent --ignore-scripts --pack-destination "$work/pack")
  echo "== 安装 plugins/$dir（$archive）"
  if ! run_dsh plugin --profile web add "$work/pack/$archive"; then
    echo "安装失败：plugins/$dir" >&2
    find "$work/home" -name '*.log' -path '*plugin-manager*' -exec tail -20 {} \; >&2 || true
    exit 1
  fi
done

echo "== 已装插件"
run_dsh plugin --profile web list
config=$(run_dsh --profile web --dump-config)
missing=0
for dir in $order; do
  name=$(node -p "require('$repo/plugins/$dir/package.json').name")
  if ! grep -qF "$name" <<<"$config"; then echo "dump-config 里找不到 $name" >&2; missing=1; fi
done
[ "$missing" = 0 ] || exit 1
echo "安装冒烟通过：$order（dsh $have）"
