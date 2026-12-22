#!/usr/bin/env bash
# 把 dsh 的数据从旧数据卷（一个 PVC，如块存储云盘）搬到 NAS。只在「原来不是用本仓库的 NAS 清单部署」时才用得到，全新部署不需要。
# 旧卷全程只读。前提：旧卷里 DSH_HOME、工作目录、用户主目录各是一个子目录（子路径在环境文件的 DSH_SERVE_OLD_SUBPATH_* 里填），
# 而且新清单（deploy/out/k8s.yaml）已经渲染好、NAS 的 PV / PVC 已经建好。
#   nas-migrate.sh up            在 dsh 所在节点起搬运 Pod（块存储卷只能挂在同一个节点上）
#   nas-migrate.sh sync          拷一遍（dsh 可以照常运行；可以多跑几次缩短最后的停机）
#   nas-migrate.sh cutover       停 dsh → 补拷并逐个文件校验 SHA-256 → 应用新清单；任一步失败就按停机前导出的旧 Deployment 拉起来
#   nas-migrate.sh down          删搬运 Pod
# 旧部署按 Deployment 处理，切换后留着、副本数为 0（同名的 StatefulSet 是另一种资源，不冲突），稳定后自己删。
# 回退：先删新的 StatefulSet 并等 Pod 消失，再 kubectl apply -f deploy/out/pre-migrate-deploy.json（停机前导出的旧 Deployment）。旧卷不要急着删，回退靠它；
# 切换之后新装的插件、改的配置、工作区新文件不在旧卷上，回退后要手工补。
# 要 kubectl、jq。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_NAS_PV DSH_SERVE_NAS_SUBDIR DSH_SERVE_RELEASE \
     DSH_SERVE_OLD_PVC DSH_SERVE_OLD_SUBPATH_DSH_HOME DSH_SERVE_OLD_SUBPATH_WORKSPACE DSH_SERVE_OLD_SUBPATH_USER_HOME
NS=$DSH_SERVE_NAMESPACE; DEP=$DSH_SERVE_DEPLOY; POD=$DEP-nas-migrate; REL=$DSH_SERVE_RELEASE; SUB=$DSH_SERVE_NAS_SUBDIR
INST=$DEP-0   # 新清单是 StatefulSet，旧数据给 0 号实例
NEW="$HERE/out/k8s.yaml"; SAVED="$HERE/out/pre-migrate-deploy.json"
sync() { K exec -i "$POD" -c c -- node --input-type=module - "$SUB" "$INST" "$REL" "$DSH_SERVE_OLD_SUBPATH_DSH_HOME" "$DSH_SERVE_OLD_SUBPATH_WORKSPACE" "$DSH_SERVE_OLD_SUBPATH_USER_HOME" "${DSH_SERVE_MIGRATE_SKIP:-}" "$@" < "$HERE/nas-sync.mjs"; }
# 线上已经在用 NAS 时，再同步会用旧卷的数据覆盖 NAS、删掉新文件
case "${1:-}" in up|sync|cutover) if K get sts "$DEP" >/dev/null 2>&1 || K get deploy "$DEP" -o yaml | grep -q "claimName: $DSH_SERVE_NAS_PV\$"; then die '线上已经在用 NAS 或已经是 StatefulSet，拒绝执行'; fi ;; esac
case "${1:-}" in
up)
  NODE=$(K get pod -l app="$DEP" -o jsonpath='{.items[0].spec.nodeName}'); IMAGE=$(K get deploy "$DEP" -o jsonpath='{.spec.template.spec.containers[0].image}')
  K create -f - <<Y
apiVersion: v1
kind: Pod
metadata: {name: $POD, namespace: $NS, labels: {app: $POD}}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 7200
  nodeSelector: {kubernetes.io/hostname: $NODE}
  tolerations: [{operator: Exists, effect: NoSchedule}]
  imagePullSecrets: [{name: $DSH_SERVE_IMAGE_PULL_SECRET}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  # 不设 fsGroup：设了会去改旧卷上文件的权限
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000}
  initContainers:
    - name: own
      image: $IMAGE
      command: ["sh", "-c", "cd /nas && mkdir -p instances/$INST releases/$REL shared/workspace shared/home && chown 1000:1000 instances/$INST releases/$REL shared/workspace shared/home"]
      securityContext: {runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, capabilities: {drop: [ALL], add: [CHOWN]}}
      resources: {requests: {cpu: 10m, memory: 16Mi}, limits: {cpu: 100m, memory: 64Mi}}
      volumeMounts: [{name: nas, mountPath: /nas, subPath: $SUB}]
  containers:
    - name: c
      image: $IMAGE
      command: ["sleep", "7200"]
      resources: {requests: {cpu: 100m, memory: 128Mi}, limits: {cpu: "1", memory: 1Gi}}
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      volumeMounts: [{name: old, mountPath: /old, readOnly: true}, {name: nas, mountPath: /nas, subPath: $SUB}]
  volumes:
    - {name: old, persistentVolumeClaim: {claimName: $DSH_SERVE_OLD_PVC, readOnly: true}}
    - {name: nas, persistentVolumeClaim: {claimName: $DSH_SERVE_NAS_PV}}
Y
  K wait "pod/$POD" --for=condition=Ready --timeout=180s ;;
sync) sync ;;
cutover)
  now() { date +%H:%M:%S; }
  [ -f "$NEW" ] || die "没有 $NEW：先跑 render.sh"
  grep -q "claimName: $DSH_SERVE_NAS_PV\$" "$NEW" || die "$NEW 挂的不是 NAS（$DSH_SERVE_NAS_PV）"
  kubectl apply --dry-run=server -f "$NEW" >/dev/null
  # 导出停机前的 Deployment，失败时按它拉起来
  K get deploy "$DEP" -o json | jq 'del(.status, .metadata.resourceVersion, .metadata.uid, .metadata.creationTimestamp, .metadata.generation, .metadata.managedFields, .metadata.annotations["deployment.kubernetes.io/revision"])' > "$SAVED"
  grep -q "\"claimName\": \"$DSH_SERVE_OLD_PVC\"" "$SAVED" || die "线上的 Deployment 挂的不是旧卷 $DSH_SERVE_OLD_PVC"
  back() { trap - ERR INT TERM; echo "$(now) ⚠️ 失败，按停机前的清单拉起旧卷版" >&2; K delete sts "$DEP" --ignore-not-found || true; K wait pod "$INST" --for=delete --timeout=120s || true; kubectl apply -f "$SAVED"; K rollout status "deploy/$DEP" --timeout=300s; exit 1; }
  T=$SECONDS; echo "$(now) 停 dsh"; trap back ERR INT TERM
  K scale "deploy/$DEP" --replicas=0; K wait pod -l app="$DEP" --for=delete --timeout=120s
  echo "$(now) 已停，补拷并校验"; sync verify
  K exec "$POD" -c c -- sh -c 'echo "{\"from\":\"\",\"by\":\"nas-migrate\"}" > "/nas/releases/$1/release.json" && touch "/nas/releases/$1/.complete"' _ "$REL"
  echo "$(now) 应用 NAS 清单"; kubectl apply -f "$NEW"; K rollout status "sts/$DEP" --timeout=300s
  trap - ERR INT TERM; echo "$(now) 就绪，中断约 $((SECONDS-T)) 秒" ;;
down) K delete pod "$POD" --ignore-not-found --grace-period=1 ;;
*) sed -n 2,12p "$0"; exit 2 ;;
esac
