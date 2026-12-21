#!/usr/bin/env bash
# 对比 NAS 和节点本地盘上的 dsh 启动耗时。只用 NAS 的 <子目录>/test/bench 目录和独立 Pod，不碰线上 dsh 容器（只读它的插件目录）。
#   nas-startup.sh seed          把脱敏的插件目录放到 NAS 测试目录（nas-e2e 也用这份）
#   nas-startup.sh bench [轮数]   计时；期间不要跑别的压测
#   nas-startup.sh plugin [目录名] 在 NAS 测试目录上量复制版本目录、卸载和重装一个本地插件的耗时，并确认装完还能启动；
#                                目录名是 local-plugins 下的（默认 ops-log），要求它是按 file: 装的
#   nas-startup.sh down          删 Pod 和 ConfigMap（NAS 测试目录保留，要自己删）
# 可选环境变量：UPLOAD=oss 经对象存储中转（默认 kubectl exec 直传）；NODE 换被测节点。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; cd "$HERE"
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_DSH_HOME DSH_SERVE_WORKSPACE_DIR DSH_SERVE_PORT \
     DSH_SERVE_LLM_KEY_ENV DSH_SERVE_TEST_NODE_DSH DSH_SERVE_NAS_PV DSH_SERVE_NAS_SUBDIR DSH_SERVE_NODE_HEAP_MB
NS=$DSH_SERVE_NAMESPACE; NODE=${NODE:-$DSH_SERVE_TEST_NODE_DSH}; POD=$DSH_SERVE_DEPLOY-nas-bench; CM=$POD; H=$DSH_SERVE_DSH_HOME
BENCH=$DSH_SERVE_NAS_SUBDIR/test/bench
[ $# -gt 0 ] || { sed -n 2,8p "$HERE/$(basename "$0")"; exit 2; }
pod() { # pod <nas|local> <命令 JSON> [额外的 env 行]
  local home="{name: nas, mountPath: $H, subPath: $BENCH}" seed=''
  if [ "$1" = local ]; then seed="{name: nas, mountPath: /seed, subPath: $BENCH, readOnly: true}"; home="{name: local, mountPath: $H}"; fi
  K delete pod "$POD" --ignore-not-found --grace-period=1 >/dev/null
  K apply -f - >/dev/null <<Y
apiVersion: v1
kind: Pod
metadata: {name: $POD, namespace: $NS, labels: {app: $POD}}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 1500
  nodeName: $NODE
  imagePullSecrets: [{name: $DSH_SERVE_IMAGE_PULL_SECRET}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, fsGroupChangePolicy: OnRootMismatch}
  initContainers:
    - name: own
      image: $IMAGE
      command: ["chown", "1000:1000", "/nasdir"]
      securityContext: {runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, capabilities: {drop: [ALL], add: [CHOWN]}}
      resources: {requests: {cpu: 10m, memory: 16Mi}, limits: {cpu: 100m, memory: 64Mi}}
      volumeMounts: [{name: nas, mountPath: /nasdir, subPath: $BENCH}]
  containers:
    - name: dsh
      image: $IMAGE
      command: $2
      env:
        - {name: POD_IP, valueFrom: {fieldRef: {fieldPath: status.podIP}}}
        - {name: DSH_HOME, value: "$H"}
        - {name: DSH_PORT, value: "$DSH_SERVE_PORT"}
        - {name: NODE_OPTIONS, value: "--max-old-space-size=$DSH_SERVE_NODE_HEAP_MB"}
        - {name: $DSH_SERVE_LLM_KEY_ENV, value: mock}
        - {name: DSH_SERVE_CLIENT_API_KEY, value: loadtest}
        - {name: DSH_SERVE_PROXY_KEY, value: loadtest-proxy-key-not-a-secret-00000}
        - {name: GIT_SSH_COMMAND, value: "ssh -i /etc/dsh-git/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/etc/dsh-git/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"}${3:-}
      resources: {requests: {cpu: 300m, memory: 768Mi}, limits: {cpu: "2", memory: 3Gi}}
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      volumeMounts:
        - $home
        ${seed:+- $seed}
        - {name: work, mountPath: "$DSH_SERVE_WORKSPACE_DIR"}
        - {name: lt, mountPath: /lt}
        - {name: patch, mountPath: /etc/dsh}
        - {name: git-ssh, mountPath: /etc/dsh-git, readOnly: true}
  volumes:
    - {name: nas, persistentVolumeClaim: {claimName: $DSH_SERVE_NAS_PV}}
    - {name: local, emptyDir: {sizeLimit: 2Gi}}
    - {name: work, emptyDir: {sizeLimit: 1Gi}}
    - {name: lt, configMap: {name: $CM}}
    - {name: patch, configMap: {name: $DSH_SERVE_DEPLOY-patch, optional: true}}
    - {name: git-ssh, secret: {secretName: $DSH_SERVE_DEPLOY-git, defaultMode: 0440, optional: true}}   # 只读 deploy key，装插件要从私有仓库拉
Y
}
finish() { # 等 Pod 结束，打印结果
  local p='' end=$((SECONDS+${WAIT:-180})); while [ $SECONDS -lt $end ]; do p=$(K get pod "$POD" -o jsonpath='{.status.phase}'); case $p in Succeeded|Failed) break ;; esac; sleep 1; done
  K logs "$POD" -c dsh; [ "$p" = Succeeded ] || { echo "Pod 状态 $p"; K describe pod "$POD" | tail -15; return 1; }
}
files() { K create configmap "$CM" --from-file=startup.mjs --from-file=plugin-install.sh --dry-run=client -o yaml | K apply -f - >/dev/null; }
case "$1" in
seed)
  IMAGE=$(live_image); files; T=$(mktemp -d); trap 'rm -rf "$T" "$T.tgz"; relay_clean' EXIT
  pod nas '["sleep", "1500"]'
  pull_profile "$T"
  # 模型和业务后端全部指向不可达地址
  sanitize_profile "$T/profiles/web/cordis.patch.yml" "http://127.0.0.1:9/v1"
  tar -C "$T" -czf "$T.tgz" .
  K wait "pod/$POD" --for=condition=Ready --timeout=180s >/dev/null
  UNPACK='rm -rf "$0/profiles" "$0/local-plugins"; s=$(date +%s%N); tar -C "$0" -xzf /tmp/s.tgz --no-same-owner --no-same-permissions; echo "解包到 NAS $(( ($(date +%s%N)-s)/1000000 )) ms，$(find "$0/profiles" "$0/local-plugins" | wc -l) 个文件和目录"'
  if [ "${UPLOAD:-direct}" = oss ]; then
    URL=$(relay_put "$T.tgz")
    printf '%s\n' "$URL" | K exec -i "$POD" -c dsh -- sh -c 'set -e; read -r u; node -e "fetch(process.argv[1]).then(async r=>{if(!r.ok){console.error(r.status);process.exit(1)}for await(const c of r.body)if(!process.stdout.write(c))await new Promise(k=>process.stdout.once(\"drain\",k))})" "$u" > /tmp/s.tgz; '"$UNPACK" "$H"
  else
    K exec -i "$POD" -c dsh -- sh -c 'set -e; cat > /tmp/s.tgz; '"$UNPACK" "$H" < "$T.tgz"
  fi
  K delete pod "$POD" --grace-period=1 >/dev/null ;;
bench)
  IMAGE=$(live_image); N=${2:-5}; files
  for _ in $(seq "$N"); do pod nas '["node", "/lt/startup.mjs", "nas", "2"]'; finish; done   # 每轮新 Pod = 重新挂载，没有客户端缓存
  pod local '["sh", "-c", "set -e; cp -a /seed/profiles /seed/local-plugins \"$DSH_HOME\"/; exec node /lt/startup.mjs local '"$N"'"]'; finish
  K delete pod "$POD" --grace-period=1 >/dev/null ;;
plugin)
  IMAGE=$(live_image); files; DIR=${2:-ops-log}; PREFIX=$(name_prefix)
  pod nas '["sh", "/lt/plugin-install.sh"]' "
        - {name: BENCH_PLUGIN, value: \"$PREFIX$DIR\"}
        - {name: BENCH_PLUGIN_DIR, value: \"$DIR\"}
        - {name: BENCH_SCOPE, value: \"${PREFIX%%/*}\"}"
  WAIT=1300 finish; K delete pod "$POD" --grace-period=1 >/dev/null ;;
down) K delete "pod/$POD" "configmap/$CM" --ignore-not-found --grace-period=1 ;;
*) sed -n 2,8p "$HERE/$(basename "$0")"; exit 2 ;;
esac
