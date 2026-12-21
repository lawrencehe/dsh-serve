#!/usr/bin/env bash
# dsh 工作台登录账号管理。账号表（CSV，含明文密码）是唯一存放处，路径在环境文件的 DSH_SERVE_WEB_USERS_CSV；
# 每次增删改都会重新生成密码哈希、同步到 K8S Secret（登录代理约 1 分钟内自动生效，不重启）。
#
# 用法：
#   users.sh list                   列出账号（不显示密码）
#   users.sh add <账号> [备注]       新建账号，随机生成密码并打印一次
#   users.sh reset <账号>            重置密码
#   users.sh del <账号>              删除账号（已登录的浏览器下次请求即失效）
#   users.sh show <账号>             打印该账号密码（转交本人用）
#   users.sh apply                  只按账号表重新同步 Secret（也用于首次部署、换 key 后）
# 两个 key 读密钥文件的 DSH_SERVE_PROXY_KEY（代理 → dsh 的信任头）、DSH_SERVE_WEB_SESSION_KEY（登录 Cookie 签名），都至少 32 字符。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/env.sh
. "$HERE/../lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_WEB_AUTH_DEPLOY DSH_SERVE_WEB_USERS_CSV DSH_SERVE_PUBLIC_HOST
CSV="$(rel "$DSH_SERVE_WEB_USERS_CSV")"; SECRET=$DSH_SERVE_WEB_AUTH_DEPLOY
HEADER="user,password,created,note"
[ -f "$CSV" ] || { mkdir -p "$(dirname "$CSV")"; printf '%s\n' "$HEADER" > "$CSV"; chmod 600 "$CSV"; }

valid_user() { [[ "$1" =~ ^[A-Za-z0-9._@-]{2,64}$ ]] || { echo "账号只能用字母、数字、. _ - @（可以用邮箱），2～64 位" >&2; exit 2; }; }
exists() { awk -F, -v u="$1" 'NR>1 && $1==u {f=1} END {exit !f}' "$CSV"; }
# 去掉了容易看混的字符（0 O 1 l I）
genpw() { node -e 'const c="ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";const b=require("crypto").randomBytes(16);let s="";for(const x of b)s+=c[x%c.length];console.log(s)'; }

apply() {
  local json
  need DSH_SERVE_PROXY_KEY DSH_SERVE_WEB_SESSION_KEY
  [ ${#DSH_SERVE_PROXY_KEY} -ge 32 ] && [ ${#DSH_SERVE_WEB_SESSION_KEY} -ge 32 ] || die "DSH_SERVE_PROXY_KEY / DSH_SERVE_WEB_SESSION_KEY 至少 32 字符"
  json=$(node -e '
const fs=require("fs"),c=require("crypto");
const rows=fs.readFileSync(process.argv[1],"utf8").split("\n").slice(1).filter(Boolean);
const out={};
for(const r of rows){const i=r.indexOf(","),j=r.indexOf(",",i+1);const u=r.slice(0,i),p=r.slice(i+1,j);
  const salt=c.randomBytes(16);const h=c.scryptSync(p.normalize("NFKC"),salt,64,{N:16384,r:8,p:1});
  out[u]=["scrypt",16384,8,1,salt.toString("base64url"),h.toString("base64url")].join("$");}
process.stdout.write(JSON.stringify(out));' "$CSV")
  K create secret generic "$SECRET" \
    --from-literal=PROXY_KEY="$DSH_SERVE_PROXY_KEY" --from-literal=SESSION_KEY="$DSH_SERVE_WEB_SESSION_KEY" --from-literal=users.json="$json" \
    --dry-run=client -o yaml | K apply -f - >/dev/null
  echo "已同步 Secret $SECRET（$(($(wc -l < "$CSV") - 1)) 个账号），登录代理约 1 分钟内生效"
}

cmd="${1:-list}"; shift || true
case "$cmd" in
  list) awk -F, 'NR>1 {printf "%-20s 建于 %s  %s\n", $1, $3, $4}' "$CSV" ;;
  add)
    u="${1:?用法: users.sh add <账号> [备注]}"; valid_user "$u"; note="${2:-}"; note="${note//,/，}"
    exists "$u" && { echo "账号 $u 已存在，要换密码用 reset" >&2; exit 2; }
    pw=$(genpw); printf '%s,%s,%s,%s\n' "$u" "$pw" "$(date +%F)" "$note" >> "$CSV"
    apply; echo "账号：$u"; echo "密码：$pw"; echo "地址：https://$DSH_SERVE_PUBLIC_HOST/" ;;
  reset)
    u="${1:?用法: users.sh reset <账号>}"; exists "$u" || { echo "没有账号 $u" >&2; exit 2; }
    pw=$(genpw); tmp=$(mktemp); awk -F, -v OFS=, -v u="$u" -v p="$pw" 'NR>1 && $1==u {$2=p} {print}' "$CSV" > "$tmp"
    cat "$tmp" > "$CSV"; rm -f "$tmp"; apply; echo "账号：$u"; echo "新密码：$pw" ;;
  del)
    u="${1:?用法: users.sh del <账号>}"; exists "$u" || { echo "没有账号 $u" >&2; exit 2; }
    tmp=$(mktemp); awk -F, -v u="$u" 'NR==1 || $1!=u' "$CSV" > "$tmp"; cat "$tmp" > "$CSV"; rm -f "$tmp"; apply ;;
  show) u="${1:?用法: users.sh show <账号>}"; awk -F, -v u="$u" 'NR>1 && $1==u {print $2; f=1} END {exit !f}' "$CSV" ;;
  apply) apply ;;
  *) sed -n '2,12p' "$0"; exit 2 ;;
esac
