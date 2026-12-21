#!/usr/bin/env bash
# dsh 插件目录按版本管理：每个版本是 NAS 上的一个目录 <子目录>/releases/<版本>/{web,local-plugins}，Deployment 挂其中一个。
#   plugin-release.sh list                       列出版本，标出当前在用的
#   plugin-release.sh adopt                      把当前在用的版本登记为「已完成」（首次部署装好插件后跑一次，之后才能以它为基础建新版本）
#   plugin-release.sh new [选项]                 从当前版本复制出新版本，装好插件并检查；不影响线上
#       --from <版本>           改从别的版本复制
#       --add <安装地址>        装或升级一个插件，可重复；如 "$DSH_SERVE_PLUGIN_REPO#<40 位提交号>&path:/plugins/<目录>"
#       --local <目录>          用本机目录更新一个已装的本地插件（file: 依赖），可重复
#       --remove <包名>         卸载一个插件，可重复
#   plugin-release.sh switch <版本> [--yes] [--force]   切换或回退：改环境文件的 DSH_SERVE_RELEASE、重新渲染并发布，会重启 dsh 容器；不加 --yes 只显示差异
# 新版本建好之后、切换之前，如果有人在网页上装过插件或改过模型配置，switch 会拒绝（否则那些改动会丢），重新 new 一次即可。
# 同事照旧可以在网页上装插件，装进的是当前版本。
# 要 kubectl、jq、envsubst。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/env.sh
. "$HERE/lib/env.sh"
need DSH_SERVE_NAMESPACE DSH_SERVE_DEPLOY DSH_SERVE_IMAGE_PULL_SECRET DSH_SERVE_DSH_HOME DSH_SERVE_PORT DSH_SERVE_NAS_PV DSH_SERVE_NAS_SUBDIR DSH_SERVE_RELEASE
NS=$DSH_SERVE_NAMESPACE; DEPLOY=$DSH_SERVE_DEPLOY; HOME_DIR=$DSH_SERVE_DSH_HOME; WEB=$HOME_DIR/profiles/web; LP=$HOME_DIR/local-plugins
RELROOT=$DSH_SERVE_NAS_SUBDIR/releases; POD=$DEPLOY-release-helper
[ $# -gt 0 ] || { sed -n 2,13p "$0"; exit 2; }
IMAGE=$(K get deploy "$DEPLOY" -o jsonpath='{.spec.template.spec.containers[0].image}')
CURRENT=$(K get deploy "$DEPLOY" -o jsonpath="{.spec.template.spec.containers[0].volumeMounts[?(@.mountPath==\"$WEB\")].subPath}" | sed -n 's#.*releases/\([^/]*\)/web$#\1#p')
[ -n "$CURRENT" ] || die "$DEPLOY 没有按版本挂插件目录（不是用 k8s.yaml.tpl 部署的？），不能用这个脚本"

helper() { # helper [新版本]：起一个挂着 releases/ 的临时 Pod；给了新版本就把它挂成插件目录
  local own='"/nas"' m=''
  K get pod "$POD" >/dev/null 2>&1 && die "已有 $POD 在跑：可能有人正在建版本。确认没有后再删掉它"
  if [ -n "${1:-}" ]; then
    own="\"/nas/$1\", \"$WEB\", \"$LP\""
    m="
        - {name: nas, mountPath: $WEB, subPath: $RELROOT/$1/web}
        - {name: nas, mountPath: $LP, subPath: $RELROOT/$1/local-plugins}"
  fi
  trap 'K delete pod "$POD" --ignore-not-found --grace-period=1 >/dev/null' EXIT
  # 密钥不带进来：两个 key 给假值，只为让插件能加载；装私有仓库的插件要 deploy key，所以挂 git 的 Secret
  K create -f - >/dev/null <<Y
apiVersion: v1
kind: Pod
metadata: {name: $POD, namespace: $NS, labels: {app: $POD}}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 1800
  imagePullSecrets: [{name: $DSH_SERVE_IMAGE_PULL_SECRET}]
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, fsGroupChangePolicy: OnRootMismatch}
  initContainers:
    - name: own
      image: $IMAGE
      command: ["chown", "1000:1000", $own]
      securityContext: {runAsUser: 0, runAsNonRoot: false, allowPrivilegeEscalation: false, capabilities: {drop: [ALL], add: [CHOWN]}}
      resources: {requests: {cpu: 10m, memory: 16Mi}, limits: {cpu: 100m, memory: 64Mi}}
      volumeMounts:
        - {name: nas, mountPath: /nas, subPath: $RELROOT}$m
  containers:
    - name: dsh
      image: $IMAGE
      command: ["sleep", "1800"]
      env:
        - {name: POD_IP, valueFrom: {fieldRef: {fieldPath: status.podIP}}}
        - {name: DSH_HOME, value: "$HOME_DIR"}
        - {name: DSH_PORT, value: "$DSH_SERVE_PORT"}
        - {name: DSH_SERVE_CLIENT_API_KEY, value: release-helper}
        - {name: DSH_SERVE_PROXY_KEY, value: release-helper-proxy-key-not-a-secret-0000}
        - {name: GIT_SSH_COMMAND, value: "ssh -i /etc/dsh-git/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=/etc/dsh-git/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes"}
      resources: {requests: {cpu: 100m, memory: 512Mi}, limits: {cpu: "2", memory: 3Gi}}
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      volumeMounts:
        - {name: home, mountPath: $HOME_DIR}
        - {name: nas, mountPath: /nas, subPath: $RELROOT}$m
        - {name: patch, mountPath: /etc/dsh, readOnly: true}
        - {name: git-ssh, mountPath: /etc/dsh-git, readOnly: true}
  volumes:
    - {name: nas, persistentVolumeClaim: {claimName: $DSH_SERVE_NAS_PV}}
    - {name: home, emptyDir: {sizeLimit: 4Gi}}
    - {name: patch, configMap: {name: $DEPLOY-patch, optional: true}}
    - {name: git-ssh, secret: {secretName: $DEPLOY-git, defaultMode: 0440, optional: true}}
Y
  K wait "pod/$POD" --for=condition=Ready --timeout=180s >/dev/null
}
in_pod() { K exec -i "$POD" -c dsh -- "$@"; }
# 网页上装插件、改配置会动到的文件；cordis.yml 是每次启动重新生成的，不算
fingerprint() { in_pod sh -c 'cd "/nas/$1/web" && cat package.json pnpm-lock.yaml cordis.patch.yml 2>/dev/null | sha256sum | cut -c1-16' _ "$1"; }
complete() { in_pod test -f "/nas/$1/.complete" </dev/null || die "版本 $1 不存在，或没有建完（首次部署的版本先跑 adopt）"; }

case "$1" in
list)
  helper
  in_pod sh -c 'cd /nas; for d in */; do d=${d%/}; m=" "; [ "$d" = "$1" ] && m="*"; if [ -f "$d/.complete" ]; then s="已完成"; else s="未完成"; fi; echo "$m $d  $s  $(tr -d "\n" < "$d/release.json" 2>/dev/null)"; done' _ "$CURRENT" </dev/null ;;
adopt)
  helper
  in_pod test -f "/nas/$CURRENT/web/package.json" </dev/null || die "当前版本 $CURRENT 里还没有 web/package.json：先让 dsh 启动一次并装好插件"
  in_pod sh -c 'set -e; [ -f "/nas/$1/release.json" ] || echo "{\"from\":\"\",\"by\":\"adopt\"}" > "/nas/$1/release.json"; touch "/nas/$1/.complete"' _ "$CURRENT" </dev/null
  echo "已登记：$CURRENT" ;;
new)
  shift; FROM=$CURRENT; ADD=(); LOCAL=(); REMOVE=()
  while [ $# -gt 0 ]; do [ $# -ge 2 ] || die "$1 缺少值"; case "$1" in
    --from) FROM=$2 ;; --add) ADD+=("$2") ;; --local) [ -f "$2/package.json" ] || die "$2 里没有 package.json"; LOCAL+=("$2") ;; --remove) REMOVE+=("$2") ;; *) die "不认识的参数 $1" ;; esac; shift 2; done
  REV=$(git -C "$DSH_SERVE_ROOT" rev-parse --short=7 HEAD 2>/dev/null || echo unknown)
  V="$(date +%Y%m%d-%H%M%S)-$REV"
  helper "$V"; complete "$FROM"; HASH=$(fingerprint "$FROM" </dev/null)
  echo "从 $FROM 复制到 $V"
  # 不带过去：手工备份（.bak-*）、插件管理器的日志、pnpm 仓库
  in_pod sh -c 'set -e; tar -C "/nas/$1/web" --exclude="./.bak-*" --exclude="*.bak-*" --exclude=./.plugin-manager --exclude=./.pnpm-store -cf - . | tar -C "$2" -xf -; cp -a "/nas/$1/local-plugins/." "$3/"' _ "$FROM" "$WEB" "$LP" </dev/null
  [ "$(fingerprint "$FROM" </dev/null)" = "$HASH" ] || die "复制期间有人改了 $FROM，请重来"
  plugin() { in_pod sh -c 'cd /tmp; dsh plugin --profile web "$@" > /tmp/out 2>&1 || { tail -c 3000 /tmp/out; exit 1; }' _ "$@" </dev/null; }
  for p in ${REMOVE[@]+"${REMOVE[@]}"}; do echo "卸载 $p"; plugin remove "$p"; done
  for d in ${LOCAL[@]+"${LOCAL[@]}"}; do
    pkg=$(sed -n 's/^ *"name": *"\([^"]*\)".*/\1/p' "$d/package.json" | head -1); n=${pkg##*/dsh-plugin-}
    echo "更新本地插件 $pkg"
    in_pod test -d "$LP/$n" </dev/null || die "local-plugins 里没有 $n"
    tar -C "$d" --exclude=node_modules -cf - . | in_pod sh -c 'set -e; rm -rf "$1"; mkdir "$1"; tar -C "$1" -xf - --no-same-owner' _ "$LP/$n"
    plugin remove "$pkg"; plugin add "file:$LP/$n"   # 同一路径的 file: 依赖 pnpm 不会重新拷贝（重启也不刷新），要先卸再装
  done
  for s in ${ADD[@]+"${ADD[@]}"}; do echo "安装 $s"; plugin add "$s"; done
  echo "检查：配置能展开、插件齐全、能启动"
  in_pod sh -c 'cd /tmp; dsh --profile web --dump-config > /tmp/out 2>&1 || { tail -c 3000 /tmp/out; exit 1; }' </dev/null
  in_pod node -e 'const fs=require("fs"),w=process.argv[1],p=JSON.parse(fs.readFileSync(w+"/package.json"));const miss=Object.keys(p.dependencies).filter(d=>!fs.existsSync(w+"/node_modules/"+d+"/package.json"));if(miss.length){console.error("缺插件",miss);process.exit(1)}' "$WEB" </dev/null
  in_pod node --input-type=module - nas 1 < "$DSH_SERVE_ROOT/deploy/acceptance/loadtest/startup.mjs"
  in_pod node -e 'const fs=require("fs"),[w,v,from,hash,by]=process.argv.slice(1),p=JSON.parse(fs.readFileSync(w+"/package.json"));const plugins=Object.fromEntries(Object.entries(p.dependencies).map(([k,s])=>[k.replace(/^@[^/]+\/dsh-plugin-/,""),(s.match(/#([0-9a-f]{7})/)||[,s])[1]]));fs.writeFileSync("/nas/"+v+"/release.json",JSON.stringify({from,fromFingerprint:hash,createdAt:new Date().toISOString(),by,plugins},null,1));fs.writeFileSync("/nas/"+v+"/.complete","")' "$WEB" "$V" "$FROM" "$HASH" "$(git config user.name || whoami)" </dev/null
  echo "已建好：$V"; echo "切换：$0 switch $V" ;;
switch)
  V=${2:-}; shift 2 || die "用法：$0 switch <版本> [--yes] [--force]"; YES=; FORCE=
  for a in "$@"; do case $a in --yes) YES=1 ;; --force) FORCE=1 ;; *) die "不认识的参数 $a" ;; esac; done
  [[ "$V" =~ ^[A-Za-z0-9._-]+$ ]] || die "版本名不对：$V"
  [ "$V" != "$CURRENT" ] || die "当前就是 $V"
  # 环境文件落后于线上时渲染出来的清单会把别人的修复覆盖掉，所以先核对
  [ "$DSH_SERVE_RELEASE" = "$CURRENT" ] || die "$DSH_SERVE_ENV 里的 DSH_SERVE_RELEASE（$DSH_SERVE_RELEASE）和线上（$CURRENT）不一致，先拉最新的环境文件核对"
  [ "$(grep -c '^DSH_SERVE_RELEASE=' "$DSH_SERVE_ENV")" = 1 ] || die "$DSH_SERVE_ENV 里要有且只有一行 DSH_SERVE_RELEASE=…"
  helper; complete "$V"
  INFO=$(in_pod sh -c 'cat "/nas/$1/release.json" 2>/dev/null || echo "{}"' _ "$V" </dev/null)
  if [ "$(jq -r '.from // ""' <<<"$INFO")" = "$CURRENT" ] && [ "$(jq -r .fromFingerprint <<<"$INFO")" != "$(fingerprint "$CURRENT" </dev/null)" ]; then
    echo "当前版本 $CURRENT 在建 $V 之后又被改过（网页上装了插件或改了配置），切过去会丢掉这些改动。重新 new 一次，或加 --force" >&2; [ -n "$FORCE" ] || exit 1
  elif [ "$(jq -r '.from // ""' <<<"$INFO")" != "$CURRENT" ]; then echo "注意：$V 不是从当前版本复制的（回退时正常），$CURRENT 上后来装的插件和改的配置不会带过去"; fi
  in_pod sh -c 'cd /nas; diff "$1/web/package.json" "$2/web/package.json"; cmp -s "$1/web/cordis.patch.yml" "$2/web/cordis.patch.yml" || echo "cordis.patch.yml 也不同"' _ "$CURRENT" "$V" </dev/null || true
  [ -n "$YES" ] || { echo "以上是 $CURRENT → $V 的差异。确认切换（会重启 dsh 容器）请加 --yes"; exit 0; }
  # 先用改过的环境文件副本渲染到临时目录并发布，成功了才改写环境文件
  NEXT="$DSH_SERVE_ENV.next"; TMP=$(mktemp -d)
  sed "s#^DSH_SERVE_RELEASE=.*#DSH_SERVE_RELEASE=$V#" "$DSH_SERVE_ENV" > "$NEXT"
  DSH_SERVE_ENV="$NEXT" DSH_SERVE_SECRETS_ENV=/dev/null "$HERE/render.sh" --out "$TMP" >/dev/null || { rm -rf "$NEXT" "$TMP"; die "渲染失败，没有切换"; }
  grep -q "releases/$V/web" "$TMP/k8s.yaml" || { rm -rf "$NEXT" "$TMP"; die "渲染结果里没有新版本，没有切换"; }
  if K apply -f "$TMP/k8s.yaml"; then cat "$NEXT" > "$DSH_SERVE_ENV"; rm -rf "$NEXT" "$TMP"; else rm -rf "$NEXT" "$TMP"; die "发布失败，环境文件没有改"; fi
  "$HERE/render.sh" >/dev/null
  K rollout status "deploy/$DEPLOY" --timeout=300s
  echo "已切换到 $V；$DSH_SERVE_ENV 已改，记得同步给其他人（别人用旧的环境文件发布会切回旧版本）" ;;
*) sed -n 2,13p "$0"; exit 2 ;;
esac
