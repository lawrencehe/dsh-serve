#!/usr/bin/env bash
# 按环境文件和密钥文件，建 / 更新 dsh 容器用的 K8S Secret 和补丁 ConfigMap（都是 create --dry-run | apply，可重复跑）。
#   secrets.sh all          下面全部
#   secrets.sh llm          模型 key            → Secret <Deployment 名>-llm（容器里的变量名是 DSH_SERVE_LLM_KEY_ENV）
#   secrets.sh client-api   接口 Bearer key     → Secret <Deployment 名>-client-api
#   secrets.sh session-pg   会话库口令          → Secret <Deployment 名>-session-pg
#   secrets.sh oss          附件桶访问密钥      → Secret <Deployment 名>-attachment-oss
#   secrets.sh git          deploy key + 主机公钥 → Secret <Deployment 名>-git
#   secrets.sh patch        deploy.patch.yml    → ConfigMap <Deployment 名>-patch
# 登录代理的 Secret（PROXY_KEY / SESSION_KEY / 账号）由 web-auth/users.sh apply 建，不在这里。
# 生效：git 那个挂成文件，Pod 里会自动更新、不用重启；其余是环境变量或启动参数，改完要重启 dsh 容器才生效。
# 密钥值不出现在命令行输出里。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY
put() { K create "$@" --dry-run=client -o yaml | K apply -f - >/dev/null; }
one() {
  case "$1" in
  llm) need DSH_SERVE_LLM_KEY_ENV DSH_SERVE_LLM_API_KEY
    put secret generic "$DSH_SERVE_DEPLOY-llm" --from-literal="$DSH_SERVE_LLM_KEY_ENV=$DSH_SERVE_LLM_API_KEY" ;;
  client-api) need DSH_SERVE_CLIENT_API_KEY
    put secret generic "$DSH_SERVE_DEPLOY-client-api" --from-literal=DSH_SERVE_CLIENT_API_KEY="$DSH_SERVE_CLIENT_API_KEY" ;;
  session-pg) need DSH_SERVE_SESSION_PG_PASSWORD
    put secret generic "$DSH_SERVE_DEPLOY-session-pg" --from-literal=DSH_SERVE_SESSION_PG_PASSWORD="$DSH_SERVE_SESSION_PG_PASSWORD" ;;
  oss) need DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET
    put secret generic "$DSH_SERVE_DEPLOY-attachment-oss" --from-literal=DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID="$DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID" \
      --from-literal=DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET="$DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_SECRET" ;;
  git) need DSH_SERVE_GIT_DEPLOY_KEY_FILE DSH_SERVE_GIT_KNOWN_HOSTS_FILE
    key=$(rel "$DSH_SERVE_GIT_DEPLOY_KEY_FILE"); hosts=$(rel "$DSH_SERVE_GIT_KNOWN_HOSTS_FILE")
    [ -f "$key" ] || die "没有私钥文件 $key"; [ -s "$hosts" ] || die "没有主机公钥文件 $hosts"
    put secret generic "$DSH_SERVE_DEPLOY-git" --from-file=id_ed25519="$key" --from-file=known_hosts="$hosts" ;;
  patch) put configmap "$DSH_SERVE_DEPLOY-patch" --from-file=deploy.patch.yml="$HERE/deploy.patch.yml" ;;
  *) sed -n 2,12p "$0"; exit 2 ;;
  esac
  echo "已更新 $1"
}
case "${1:-}" in
  all) for n in llm client-api session-pg oss git patch; do one "$n"; done ;;
  *) one "${1:-}" ;;
esac
