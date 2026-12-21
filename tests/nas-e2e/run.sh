#!/usr/bin/env bash
# NAS 上的整套测试环境：独立 Pod、假模型、临时 PG，只写 NAS 的 <子目录>/test/e2e/。不碰线上 dsh 容器和真实的库。
# 换存储、改挂载结构、升级 dsh 前用它验证。先跑过 ../loadtest/nas-startup.sh seed，并渲染过部署清单（deploy/render.sh）。
#   run.sh up                 起 driver，把 test/bench 的脱敏插件目录做成初始版本 r0
#   run.sh deploy '<JSON>'    按部署清单生成并部署一个被测 dsh，参数见 variant.mjs；等到接口可用
#   run.sh case <用例> <被测 Deployment 名> [参数]   在 driver 里跑 cases.mjs
#   run.sh load <被测 Deployment 名> <conc|fill|resume> …   同 ../loadtest/load.mjs
#   run.sh bench [并发] [秒]   NAS 与节点本地盘对比，按 NAS、本地、本地、NAS 各跑一遍（约 15 分钟）；期间不要跑别的
#   run.sh down               删掉全部测试资源（NAS 上的 test/ 目录另删）
# 被测 Deployment 的名字用 <Deployment 名>-nas-e2e-a / -b（down 只删这两个）。
# 要 kubectl、jq、node。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; cd "$HERE"
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_PORT DSH_SERVE_PUBLIC_HOST DSH_SERVE_NAS_PV DSH_SERVE_NAS_SUBDIR \
     DSH_SERVE_INSTANCE DSH_SERVE_LLM_KEY_ENV DSH_SERVE_NODE_HEAP_MB DSH_SERVE_TEST_NODE_DSH DSH_SERVE_TEST_NODE_DRV DSH_SERVE_TEST_INPUTS DSH_SERVE_NPM_REGISTRY
NS=$DSH_SERVE_NAMESPACE; E2E=$DSH_SERVE_DEPLOY-nas-e2e; DRV=$E2E-driver; PORT=$DSH_SERVE_PORT; export E2E_NAME=$E2E
MANIFEST="$DSH_SERVE_ROOT/deploy/out/k8s.yaml"; LT="$HERE/../loadtest"
TEST=$DSH_SERVE_NAS_SUBDIR/test
[ $# -gt 0 ] || { sed -n 2,11p "$HERE/$(basename "$0")"; exit 2; }
files() { K create configmap "$E2E" --from-file="$LT/mock-llm.mjs" --from-file="$LT/mock-plans.json" --from-file="$LT/probe.cjs" --from-file="$LT/load.mjs" --from-file=pg.mjs --from-file=cases.mjs --dry-run=client -o yaml | K apply -f - >/dev/null; }
ip() { K get pod -l app="$1" --field-selector=status.phase=Running -o jsonpath='{.items[0].status.podIP}'; }
case "$1" in
up)
  IMAGE=$(live_image); files
  # 部署补丁照搬线上的，模型地址换成假模型；换完还有别的外部地址就停下
  K get configmap "$DSH_SERVE_DEPLOY-patch" -o json | jq --arg name "$E2E-patch" --arg ns "$NS" --arg mock "http://$DRV:8000/v1" --arg q "'" \
    '{apiVersion, kind, metadata: {name: $name, namespace: $ns}, data: (.data | map_values(gsub("(?<k>baseURL:\\s*)[\"" + $q + "]?https?://[^\\s\"" + $q + "]*[\"" + $q + "]?"; .k + $mock)))}' | K apply -f - >/dev/null
  left=$(K get configmap "$E2E-patch" -o json | jq -r '.data[]' | grep -oE "https?://[^][:space:]\"'},)]+" | grep -vF "http://$DRV:8000/v1" || true)
  if [ -n "${DSH_SERVE_LOADTEST_ALLOW_RE:-}" ]; then left=$(printf '%s\n' "$left" | grep -vE "$DSH_SERVE_LOADTEST_ALLOW_RE" || true); fi
  [ -z "$left" ] || { echo '补丁里仍有外部地址，停止：' >&2; printf '%s\n' "$left" >&2; exit 1; }
  sed "s#__NAME__#$E2E#g; s#__NS__#$NS#g; s#__PULL__#$DSH_SERVE_IMAGE_PULL_SECRET#g; s#__IMAGE__#$IMAGE#g; s#__NODE_DRV__#$DSH_SERVE_TEST_NODE_DRV#g; s#__NPM_REGISTRY__#$DSH_SERVE_NPM_REGISTRY#g" driver.yaml.tpl | K apply -f - >/dev/null
  K delete pod "$E2E-init" --ignore-not-found >/dev/null
  # 测试用的附件配置：单独的桶前缀 selftest/nas-e2e（只有 deploy 时给了 "oss":true 才真的连桶）
  OSS_CONF='\n- id: dsh-serve-attachment-oss\n  config: {bucket: !!js process.env.DSH_SERVE_ATTACHMENT_OSS_BUCKET, region: !!js process.env.DSH_SERVE_ATTACHMENT_OSS_REGION, endpoint: !!js process.env.DSH_SERVE_ATTACHMENT_OSS_ENDPOINT, publicEndpoint: !!js process.env.DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT, prefix: selftest/nas-e2e}\n'
  K create -f - >/dev/null <<Y
apiVersion: v1
kind: Pod
metadata: {name: $E2E-init, namespace: $NS}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 600
  imagePullSecrets: [{name: $DSH_SERVE_IMAGE_PULL_SECRET}]
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000}
  initContainers:
    - name: own
      image: $IMAGE
      command: ["chown", "1000:1000", "/r"]
      securityContext: {runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, capabilities: {drop: [ALL], add: [CHOWN]}}
      volumeMounts: [{name: nas, mountPath: /r, subPath: $TEST/e2e/releases/r0}]
  containers:
    - name: c
      image: $IMAGE
      command: ["sh", "-c", "set -e; rm -rf /r/web /r/local-plugins /r/.complete; cp -a /seed/profiles/web /r/web; cp -a /seed/local-plugins /r/; sed -i 's#http://127.0.0.1:9/v1#http://$DRV:8000/v1#' /r/web/cordis.patch.yml; printf '$OSS_CONF' >> /r/web/cordis.patch.yml; echo '{}' > /r/release.json; touch /r/.complete; tail -5 /r/web/cordis.patch.yml"]
      volumeMounts: [{name: nas, mountPath: /r, subPath: $TEST/e2e/releases/r0}, {name: nas, mountPath: /seed, subPath: $TEST/bench, readOnly: true}]
  volumes: [{name: nas, persistentVolumeClaim: {claimName: $DSH_SERVE_NAS_PV}}]
Y
  K wait "pod/$E2E-init" --for=jsonpath='{.status.phase}'=Succeeded --timeout=240s || { K logs "$E2E-init"; exit 1; }
  K logs "$E2E-init"; K delete pod "$E2E-init" >/dev/null
  K wait "pod/$DRV" --for=condition=Ready --timeout=240s || { K logs "$DRV" -c pg --tail=40; exit 1; } ;;
deploy)
  [ -f "$MANIFEST" ] || die "没有 $MANIFEST：先跑 deploy/render.sh"
  files; N=$(jq -r .name <<<"$2"); M=${MANIFEST_OUT:-/dev/null}
  K create --dry-run=client -f "$MANIFEST" -o json | node variant.mjs "$2" | tee "$M" | K apply -f -
  K rollout status "deploy/$N" --timeout=240s
  K exec "$DRV" -c load -- node -e 'const t=Date.now();(async()=>{for(;;){const ok=await fetch(process.argv[1],{headers:{authorization:"Bearer loadtest"},signal:AbortSignal.timeout(3000)}).then(r=>r.ok,()=>false);if(ok)return;if(Date.now()-t>60000){console.error("接口没起来");process.exit(1)}await new Promise(r=>setTimeout(r,200))}})()' "http://$(ip "$N"):$PORT/v1/parameters" || { K logs "deploy/$N" -c dsh --tail=40; exit 1; } ;;
case) files; c=$2; n=$3; shift 3; K exec -i "$DRV" -c load -- env PUBLIC_HOST="$DSH_SERVE_PUBLIC_HOST" TEST_INPUTS="$DSH_SERVE_TEST_INPUTS" node --input-type=module - "$c" "http://$(ip "$n"):$PORT" "$@" < cases.mjs ;;
load) n=$2; m=$3; shift 3; K exec "$DRV" -c load -- env MOCK=http://127.0.0.1:8000 LOAD_INPUTS="$DSH_SERVE_TEST_INPUTS" ${LOAD_QUERY:+LOAD_QUERY="$LOAD_QUERY"} node /lt/load.mjs "$m" "http://$(ip "$n"):$PORT" loadtest "$@" ;;
bench)
  C=${2:-50}; SECS=${3:-60}; NODE=${NODE:-$DSH_SERVE_TEST_NODE_DSH}; i=0; T=$(date +%H%M%S)
  for m in nas local local nas; do
    i=$((i+1)); L=false; [ $m = local ] && L=true
    "$HERE/run.sh" deploy '{"name":"'"$E2E"'-a","inst":"bench-'"$T-$i"'","release":"r0","node":"'"$NODE"'","local":'$L'}' >/dev/null
    echo "BENCH $m $i"; "$HERE/run.sh" load "$E2E-a" conc "$C" "$SECS"; "$HERE/run.sh" load "$E2E-a" fill 100 1 25
  done ;;
down)
  K delete deploy "$E2E-a" "$E2E-b" --ignore-not-found; K delete pod "$DRV" "$E2E-init" --ignore-not-found --grace-period=1
  K delete svc "$DRV" --ignore-not-found; K delete configmap "$E2E" "$E2E-patch" --ignore-not-found ;;
*) sed -n 2,11p "$HERE/$(basename "$0")"; exit 2 ;;
esac
