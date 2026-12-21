#!/usr/bin/env bash
# NAS 断网 N 秒（默认 60）再恢复，看 dsh 的表现：被测 dsh 经一个 TCP 转发 Pod 挂 NAS，转发暂停 = 网络中断。先跑过 run.sh up。
#   cut.sh [秒数]
# 不用「在存储侧停用挂载点」的办法：它不影响已经挂上的连接，测不出东西。
# 收尾必须先恢复转发、删被测 Pod，再删转发 Pod，否则节点上会留下卡死的 hard 挂载。
# 只适用于 NFS 协议的 NAS（转发 2049 端口）；CSI 驱动和挂载参数读环境文件。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_DSH_HOME DSH_SERVE_WORKSPACE_DIR DSH_SERVE_NAS_PV DSH_SERVE_NAS_CSI_DRIVER DSH_SERVE_NAS_PATH \
     DSH_SERVE_TEST_NODE_DSH DSH_SERVE_TEST_NODE_DRV
NS=$DSH_SERVE_NAMESPACE; SECS=${1:-60}; E2E=$DSH_SERVE_DEPLOY-nas-e2e; N=$E2E-cut; B=$E2E-b
NODE=${NODE:-$DSH_SERVE_TEST_NODE_DSH}; NODE_DRV=${NODE_DRV:-$DSH_SERVE_TEST_NODE_DRV}
IMAGE=$(live_image)
SERVER=$(K get pv "$DSH_SERVE_NAS_PV" -o jsonpath='{.spec.csi.volumeAttributes.server}')
now() { date -u +%H:%M:%S; }
cleanup() {
  K exec "$N" -- rm -f /tmp/cut || true
  K delete deploy "$B" --ignore-not-found --timeout=60s || true
  if ! K wait pod -l app="$B" --for=delete --timeout=180s; then echo "⚠️ 被测 Pod 没删干净，保留转发 Pod $N，请人工处理" >&2; return; fi
  K delete pvc "$N" --ignore-not-found; kubectl delete pv "$N" --ignore-not-found; K delete pod "$N" --ignore-not-found --grace-period=1
}
trap cleanup EXIT
K apply -f - >/dev/null <<Y
apiVersion: v1
kind: Pod
metadata: {name: $N, namespace: $NS, labels: {app: $N}}
spec:
  restartPolicy: Never
  nodeName: $NODE_DRV
  imagePullSecrets: [{name: $DSH_SERVE_IMAGE_PULL_SECRET}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000}
  containers:
    - name: proxy
      image: $IMAGE
      readinessProbe: {tcpSocket: {port: 2049}, periodSeconds: 1}
      resources: {requests: {cpu: 100m, memory: 64Mi}, limits: {cpu: "1", memory: 256Mi}}
      command: ["node", "-e", "const net=require('net'),fs=require('fs');let cut=false;const all=new Set();net.createServer(c=>{const u=net.connect(2049,process.argv[1]);for(const s of [c,u]){all.add(s);s.setNoDelay(true);s.on('error',()=>{});s.on('close',()=>{all.delete(s);c.destroy();u.destroy()})}c.pipe(u);u.pipe(c);if(cut){c.pause();u.pause()}}).listen(2049);setInterval(()=>{const n=fs.existsSync('/tmp/cut');if(n===cut)return;cut=n;for(const s of all)cut?s.pause():s.resume();console.log(new Date().toISOString(),cut?'断开':'恢复',all.size)},100)", "$SERVER"]
Y
K wait "pod/$N" --for=condition=Ready --timeout=120s >/dev/null
IP=$(K get pod "$N" -o jsonpath='{.status.podIP}')
# 经转发 Pod 挂同一个 NAS：端口都固定成 2049，免得挂载时去问 portmapper
K apply -f - <<Y
apiVersion: v1
kind: PersistentVolume
metadata: {name: $N}
spec:
  capacity: {storage: 10Gi}
  accessModes: [ReadWriteMany]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef: {namespace: $NS, name: $N}
  mountOptions: ["nolock,tcp,noresvport,port=2049,mountport=2049,mountproto=tcp", "vers=3"]
  csi: {driver: $DSH_SERVE_NAS_CSI_DRIVER, volumeHandle: $N, volumeAttributes: {server: "$IP", path: "$DSH_SERVE_NAS_PATH"}}
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: $N, namespace: $NS}
spec: {accessModes: [ReadWriteMany], storageClassName: "", volumeName: $N, resources: {requests: {storage: 10Gi}}}
Y
"$HERE/run.sh" deploy '{"name":"'"$B"'","inst":"cut","release":"r0","node":"'"$NODE"'","pvc":"'"$N"'"}'
K exec "deploy/$B" -c dsh -- grep -m1 " $DSH_SERVE_DSH_HOME nfs" /proc/mounts
"$HERE/run.sh" case watch "$B" $((SECS+75)) & W=$!
sleep 10
K exec "$N" -- touch /tmp/cut; T=$SECONDS; echo "$(now) 已断开"
K exec "deploy/$B" -c dsh -- timeout -s KILL 8 sh -c 'date > "$0/.probe" && echo 写入成功' "$DSH_SERVE_WORKSPACE_DIR" || echo "$(now) 断开期间写 NAS 没有完成（8 秒）"
while [ $((SECONDS-T)) -lt "$SECS" ]; do sleep 1; done
K exec "$N" -- rm -f /tmp/cut; echo "$(now) 已恢复"
wait $W && RC=0 || RC=1
K exec "deploy/$B" -c dsh -- timeout -s KILL 10 sh -c 'date > "$0/.probe" && echo 恢复后写入成功; rm -f "$0/.probe"' "$DSH_SERVE_WORKSPACE_DIR" || RC=1
K get pod -l app="$B"; K get events --sort-by=.lastTimestamp | grep "$B" | grep -v -E 'Pull|Created|Scheduled|AllocIP' | tail -8 || true
exit $RC
