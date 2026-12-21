# tests/ 下 shell 脚本共用：加载环境（和 deploy/ 同一份），外加压测 / NAS 测试都要用的几个函数。
#   HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; . "$HERE/../lib/common.sh"
# shellcheck source=../../deploy/lib/env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/../../deploy/lib" && pwd)/env.sh"

# 被测 dsh 用的镜像：和线上同一个，现查
live_image() { K get deploy "$DSH_SERVE_DEPLOY" -o jsonpath='{.spec.template.spec.containers[0].image}'; }
# 插件包名前缀（如 @dsh-serve/dsh-plugin-），读仓库根 package.json
name_prefix() { node -p 'require(process.argv[1]).dshServe.namePrefix' "$DSH_SERVE_ROOT/package.json"; }

# 把线上的插件目录（profiles/web、local-plugins）拷一份到本机目录 $1，不含手工备份和插件管理器日志
pull_profile() {
  K exec "deploy/$DSH_SERVE_DEPLOY" -c dsh -- tar -C "$DSH_SERVE_DSH_HOME" --exclude='.bak-*' --exclude='*.bak-*' --exclude=.plugin-manager -cf - profiles/web local-plugins | tar -C "$1" -xf -
}

# 脱敏：sanitize_profile <cordis.patch.yml> <假模型地址，如 http://<假模型 Pod 的 IP>:8000/v1>
# 模型提供商的 baseURL 全部指向假模型；业务后端用环境文件里的 DSH_SERVE_LOADTEST_SED 换掉（一般指向不可达地址 https://127.0.0.1:9）。
# 换完之后文件里还有别的外部地址就停下：宁可不测，也不让压测流量打到真实后端。确实要留的地址写进 DSH_SERVE_LOADTEST_ALLOW_RE。
sanitize_profile() {
  local p=$1 mock=$2 left
  sed -i -E "s#(baseURL:[[:space:]]*)[\"']?https?://[^[:space:]\"']*[\"']?#\\1$mock#" "$p"
  if [ -n "${DSH_SERVE_LOADTEST_SED:-}" ]; then sed -i -E "$DSH_SERVE_LOADTEST_SED" "$p"; fi
  left=$(grep -oE "https?://[^][:space:]\"'},)]+" "$p" | grep -vF "$mock" | grep -vE '^https?://127\.0\.0\.1(:|/|$)' || true)
  if [ -n "${DSH_SERVE_LOADTEST_ALLOW_RE:-}" ]; then left=$(printf '%s\n' "$left" | grep -vE "$DSH_SERVE_LOADTEST_ALLOW_RE" || true); fi
  if [ -n "$left" ]; then echo '脱敏后仍有外部地址，停止（用 DSH_SERVE_LOADTEST_SED 换掉，或写进 DSH_SERVE_LOADTEST_ALLOW_RE）：' >&2; printf '%s\n' "$left" | sort -u >&2; return 1; fi
}

# 经对象存储中转（UPLOAD=oss）：relay_put <本地文件> → 打印 15 分钟有效的下载地址；对象私有，relay_clean 删掉。
# 运维机到集群的上行太慢、kubectl exec 直传卡住时才用。要 ossutil 和它自己的凭据配置。
RELAY_OBJ=""
relay_put() {
  need DSH_SERVE_RELAY_OSS_BUCKET DSH_SERVE_RELAY_OSS_ENDPOINT
  RELAY_OBJ="oss://$DSH_SERVE_RELAY_OSS_BUCKET/relay/$(date -u +%Y%m%dT%H%M%SZ)-$(head -c8 /dev/urandom | od -An -tx1 | tr -d ' \n')/file"
  ossutil cp "$1" "$RELAY_OBJ" -e "$DSH_SERVE_RELAY_OSS_ENDPOINT" --acl private -f >/dev/null
  ossutil presign "$RELAY_OBJ" -e "$DSH_SERVE_RELAY_OSS_ENDPOINT" --expires-duration 15m | grep -m1 '^https://'
}
relay_clean() { [ -z "$RELAY_OBJ" ] || ossutil rm "$RELAY_OBJ" -e "$DSH_SERVE_RELAY_OSS_ENDPOINT" >/dev/null 2>&1 || echo "⚠️ 删除中转对象失败：$RELAY_OBJ" >&2; }
