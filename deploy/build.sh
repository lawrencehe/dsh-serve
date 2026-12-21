#!/usr/bin/env bash
# 构建 dsh 镜像并推到镜像仓库。在能访问基础镜像仓库和 npm 源的机器上跑；先自己 docker login 好推送地址。
#   build.sh               构建并推送 DSH_SERVE_IMAGE_PUSH
#   build.sh --no-push     只构建
#   build.sh --deploy      推完后重启 dsh（Deployment 副本数为 0 时只推不重启）；会中断服务约 1 分钟
# 版本、基础镜像、npm 源、要删的可选包、容器内路径都读环境文件（见 env.example）。
# 构建机和集群的 CPU 架构不同（如 arm64 构建 amd64）时，模拟构建很慢，尽量换同架构的构建机。
# 构建机推镜像仓库太慢（跨境等）时，自行加一层中转：docker save 到集群同地域的机器上 docker load 再推。本脚本不含这条链路。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
need DSH_SERVE_IMAGE DSH_SERVE_IMAGE_PUSH DSH_SERVE_DSH_VERSION DSH_SERVE_PNPM_VERSION DSH_SERVE_NODE_IMAGE DSH_SERVE_NPM_REGISTRY \
     DSH_SERVE_TZ DSH_SERVE_DSH_HOME DSH_SERVE_WORKSPACE_DIR DSH_SERVE_PORT
[ -n "${DSH_SERVE_DSH_PRUNE+set}" ] || die "缺少参数：DSH_SERVE_DSH_PRUNE（要保留全部可选包就写成空串）"
PUSH=1; DEPLOY=0
for a in "$@"; do case "$a" in --no-push) PUSH=0 ;; --deploy) DEPLOY=1 ;; *) die "不认识的参数 $a" ;; esac; done
[ "$DEPLOY" = 0 ] || [ "$PUSH" = 1 ] || die "--deploy 不能和 --no-push 一起用"

echo "[1/3] 构建 $DSH_SERVE_IMAGE_PUSH（dsh $DSH_SERVE_DSH_VERSION）"
chmod 755 "$HERE/entrypoint.sh"
docker build --platform "${DSH_SERVE_BUILD_PLATFORM:-linux/amd64}" \
  --build-arg NODE_IMAGE="$DSH_SERVE_NODE_IMAGE" --build-arg NPM_REGISTRY="$DSH_SERVE_NPM_REGISTRY" \
  --build-arg DSH_VERSION="$DSH_SERVE_DSH_VERSION" --build-arg PNPM_VERSION="$DSH_SERVE_PNPM_VERSION" \
  --build-arg DSH_PRUNE="$DSH_SERVE_DSH_PRUNE" --build-arg TZ="$DSH_SERVE_TZ" \
  --build-arg DSH_HOME="$DSH_SERVE_DSH_HOME" --build-arg WORKSPACE_DIR="$DSH_SERVE_WORKSPACE_DIR" --build-arg DSH_PORT="$DSH_SERVE_PORT" \
  -t "$DSH_SERVE_IMAGE_PUSH" -f "$HERE/Dockerfile" "$HERE"
docker run --rm --entrypoint dsh "$DSH_SERVE_IMAGE_PUSH" --version

if [ "$PUSH" = 1 ]; then echo "[2/3] 推送"; docker push "$DSH_SERVE_IMAGE_PUSH"; else echo "[2/3] 加了 --no-push，跳过推送"; fi

if [ "$DEPLOY" = 1 ]; then
  need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY
  echo "[3/3] 重启 $DSH_SERVE_NAMESPACE/$DSH_SERVE_DEPLOY"
  r=$(K get deploy "$DSH_SERVE_DEPLOY" -o jsonpath='{.spec.replicas}')
  if [ "${r:-0}" -gt 0 ]; then
    K rollout restart "deploy/$DSH_SERVE_DEPLOY" && K rollout status "deploy/$DSH_SERVE_DEPLOY" --timeout=10m
  else echo "  Deployment 副本数为 0，只推镜像不重启"; fi
else echo "[3/3] 未加 --deploy，不重启；清单里 imagePullPolicy 是 Always，下次重启即用新镜像"; fi
