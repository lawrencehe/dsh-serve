#!/usr/bin/env bash
# dsh 单容器压测。用假模型，不碰线上 dsh 容器（只从它读一份插件目录）。先看 deploy/acceptance/README.md「压测」。
#   run.sh driver                      起假模型 + 发压端
#   run.sh dsh <CPU> <内存> <堆MB>      （重）建被测 Pod，如 run.sh dsh 1 1Gi 700
#   run.sh conc <并发列表> <每档秒数>     并发档
#   run.sh fill <会话数列表> <每会话轮数> <并发> [用户数] [等待秒数] [快照 1]   驻留档
#   run.sh resume <会话数> <等待秒数>     各问一句 → 等空闲释放 → 各续问一句，看内存和续聊
#   run.sh snaps | getsnap <Pod 内路径> <本地文件>   列出 / 取回堆快照（用 heapdiff.mjs 对比）
#   run.sh down                        全部删除
# 可选环境变量：
#   CLIENT_API_REF      被测 client-api 取本仓库的哪个提交（默认用线上装着的那份，不替换）
#   CLIENT_API_CONFIG   覆盖 client-api 配置，逗号分隔，如 'idleReleaseMs: 30000, maxConcurrentTurns: 50'
#   UPLOAD=oss          插件目录经对象存储中转（默认 kubectl exec 直传）
#   LOAD_QUERY          每问问什么
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; cd "$HERE"
# shellcheck source=../lib/common.sh
. "$HERE/../lib/common.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_DSH_HOME DSH_SERVE_WORKSPACE_DIR DSH_SERVE_PORT \
     DSH_SERVE_LLM_KEY_ENV DSH_SERVE_TEST_NODE_DSH DSH_SERVE_TEST_NODE_DRV DSH_SERVE_TEST_INPUTS
NAME=$DSH_SERVE_DEPLOY-loadtest; DRV=$NAME-driver; PORT=$DSH_SERVE_PORT
[ $# -gt 0 ] || { sed -n 2,14p "$HERE/$(basename "$0")"; exit 2; }
files() { K create configmap "$NAME-files" --from-file=mock-llm.mjs --from-file=mock-plans.json --from-file=probe.cjs --from-file=load.mjs --dry-run=client -o yaml | K apply -f - >/dev/null; }
ip() { K get pod "$1" -o jsonpath='{.status.podIP}'; }
fill() { sed -e "s#__NAME__#$NAME#g; s#__NS__#$DSH_SERVE_NAMESPACE#g; s#__PULL__#$DSH_SERVE_IMAGE_PULL_SECRET#g; s#__IMAGE__#$IMAGE#g" \
  -e "s#__NODE_DRV__#$DSH_SERVE_TEST_NODE_DRV#g; s#__NODE_DSH__#$DSH_SERVE_TEST_NODE_DSH#g; s#__DSH_HOME__#$DSH_SERVE_DSH_HOME#g; s#__WORKSPACE__#$DSH_SERVE_WORKSPACE_DIR#g" \
  -e "s#__PORT__#$PORT#g; s#__LLM_KEY_ENV__#$DSH_SERVE_LLM_KEY_ENV#g; s#__PATCH_CM__#$DSH_SERVE_DEPLOY-patch#g; s#__CPU__#${1:-}#g; s#__MEM__#${2:-}#g; s#__HEAP__#${3:-}#g" "$4"; }
case "$1" in
driver)
  IMAGE=$(live_image); files; K delete pod "$DRV" --ignore-not-found --grace-period=1 >/dev/null
  fill "" "" "" driver.yaml.tpl | K apply -f -
  K wait "pod/$DRV" --for=condition=Ready --timeout=300s ;;
dsh)
  [ $# -eq 4 ] || die "用法：run.sh dsh <CPU> <内存> <堆MB>"
  IMAGE=$(live_image); files; MOCK=$(ip "$DRV"); [ -n "$MOCK" ] || die "先跑 run.sh driver"
  T=$(mktemp -d); trap 'rm -rf "$T" "$T.tgz"; relay_clean' EXIT
  pull_profile "$T"
  P="$T/profiles/web/cordis.patch.yml"
  # 模型指向假服务；业务后端全部换成不可达地址，不让压测流量打到真实后端
  sanitize_profile "$P" "http://$MOCK:8000/v1"
  PREFIX=$(name_prefix)
  if [ -n "${CLIENT_API_CONFIG:-}" ]; then printf -- '- id: dsh-serve-client-api\n  name: "%sclient-api"\n  config: {dataDir: %s/client-api, %s}\n' "$PREFIX" "$DSH_SERVE_DSH_HOME" "$CLIENT_API_CONFIG" >> "$P"; fi
  if [ -n "${CLIENT_API_REF:-}" ]; then
    C="$T/profiles/web/node_modules/${PREFIX}client-api"; [ -d "$C" ] || die "线上的插件目录里没有 ${PREFIX}client-api"
    git -C "$DSH_SERVE_ROOT" archive "$CLIENT_API_REF" plugins/client-api/lib plugins/client-api/package.json plugins/client-api/cordis.patch.yml | tar -C "$T" -xf -
    rm -rf "$C/lib"; cp -r "$T"/plugins/client-api/* "$C/"; rm -rf "$T/plugins"
  fi
  K delete pod "$NAME" --ignore-not-found --grace-period=1 >/dev/null
  fill "$2" "$3" "$4" pods.yaml.tpl | K apply -f -
  until K get pod "$NAME" -o jsonpath='{.status.initContainerStatuses[0].state.running}' | grep -q started; do sleep 1; done
  if [ "${UPLOAD:-direct}" = oss ]; then
    tar -C "$T" -czf "$T.tgz" .; URL=$(relay_put "$T.tgz")
    # 地址经 stdin 传进容器，不出现在进程参数里
    printf '%s\n' "$URL" | K exec -i "$NAME" -c wait-files -- sh -c 'read -r u; node -e "fetch(process.argv[1]).then(async r=>{if(!r.ok){console.error(r.status);process.exit(1)}for await(const c of r.body)process.stdout.write(c)})" "$u" | tar -C "$0" -xzf - --no-same-owner --no-same-permissions && touch "$0/.lt-ready"' "$DSH_SERVE_DSH_HOME"
  else
    tar -C "$T" -cf - . | K exec -i "$NAME" -c wait-files -- sh -c 'tar -C "$0" -xf - --no-same-owner --no-same-permissions 2>/dev/null; touch "$0/.lt-ready"' "$DSH_SERVE_DSH_HOME"
  fi
  K wait "pod/$NAME" --for=condition=Ready --timeout=120s
  for _ in $(seq 60); do K exec "$DRV" -c load -- node -e 'fetch(process.argv[1],{headers:{authorization:"Bearer loadtest"},signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "http://$(ip "$NAME"):$PORT/v1/parameters" >/dev/null 2>&1 && echo ready && exit 0; sleep 1; done
  echo '未就绪'; K logs "$NAME" --tail=30; exit 1 ;;
conc|fill|resume)
  m=$1; shift
  K exec "$DRV" -c load -- env MOCK="http://127.0.0.1:8000" LOAD_INPUTS="$DSH_SERVE_TEST_INPUTS" ${LOAD_QUERY:+LOAD_QUERY="$LOAD_QUERY"} node /lt/load.mjs "$m" "http://$(ip "$NAME"):$PORT" loadtest "$@" ;;
snaps) K exec "$NAME" -c dsh -- sh -c 'ls -la /snap/*.heapsnapshot' ;;
getsnap) K exec "$NAME" -c dsh -- cat "$2" > "$3" ;;
down) K delete pod "$NAME" "$DRV" --ignore-not-found --grace-period=1; K delete configmap "$NAME-files" --ignore-not-found ;;
*) sed -n 2,14p "$HERE/$(basename "$0")"; exit 2 ;;
esac
