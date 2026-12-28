#!/usr/bin/env bash
# DSH Serve 单主机安装脚本：随离线包一起交付，在目标主机上跑（要能用 docker，一般是 root）。
# 目标主机不需要联网，也不需要装 node、git、compose 插件：这些都在包里或镜像里。
#
#   install.sh check                     装前检查：架构、docker、内存、磁盘、端口，不改任何东西
#   install.sh install [选项]            首次安装：核对校验值 → 载入镜像 → 解开插件目录 → 生成密钥 → 起服务 → 自测
#       --home <目录>        安装到哪（默认 /opt/dsh-serve）；配置、密钥、数据都在它下面
#       --public-url <地址>  工作台对外的地址，如 https://dsh.example.com/（默认 http://<本机名>:8080/）
#       --web-bind <地址>    登录代理监听在哪，默认 0.0.0.0:8080（前面另有反向代理时用 127.0.0.1:8080）
#       --api-bind <地址>    client-api（/v1/*，给业务网关）监听在哪，默认 127.0.0.1:3080
#       --tz <时区>          默认取本机时区
#   install.sh upgrade [--force]         用这个包升级已装好的一套（换镜像和插件版本目录，会重启，约半分钟）；模型和插件配置会带过去，
#                                        网页上装过而新包里没有的插件会丢，发现时停下，--force 才继续
#   install.sh rollback                  退回升级前的版本
#   install.sh user add|reset|del|show <账号> [备注] ｜ user list     工作台登录账号
#   install.sh selftest                  自测（不调模型；会留下一个空白会话和两个很小的附件）
#   install.sh status | logs [服务] | restart | down | up
# 已装好之后，后面这些命令可以直接用 <安装目录>/install.sh 跑。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "错误：$*" >&2; exit 1; }
say() { echo "== $*"; }
CMD="${1:-}"; [ $# -gt 0 ] && shift || true

# 安装目录：--home > 环境变量 > 脚本就在安装目录里 > 默认
DSH_SERVE_HOME="${DSH_SERVE_HOME:-}"
if [ -z "$DSH_SERVE_HOME" ]; then
  if [ -f "$HERE/env" ] && [ -d "$HERE/app" ]; then DSH_SERVE_HOME="$HERE"; else DSH_SERVE_HOME=/opt/dsh-serve; fi
fi
PUBLIC_URL=""; WEB_BIND="0.0.0.0:8080"; API_BIND="127.0.0.1:3080"; TZ_NAME=""
ARGS=()
while [ $# -gt 0 ]; do case "$1" in
  --home) DSH_SERVE_HOME=${2:?--home 缺目录}; shift 2 ;;
  --public-url) PUBLIC_URL=${2:?--public-url 缺地址}; shift 2 ;;
  --web-bind) WEB_BIND=${2:?--web-bind 缺地址}; shift 2 ;;
  --api-bind) API_BIND=${2:?--api-bind 缺地址}; shift 2 ;;
  --tz) TZ_NAME=${2:?--tz 缺时区}; shift 2 ;;
  *) ARGS+=("$1"); shift ;;
esac; done
H="$DSH_SERVE_HOME"

# docker compose：优先用主机自带的插件，没有就用包里带的可执行文件
compose_bin() {
  if docker compose version >/dev/null 2>&1; then echo "docker compose"; return; fi
  local b
  for b in "$H/bin/docker-compose" "$HERE/bin/docker-compose"; do if [ -x "$b" ]; then echo "$b"; return; fi; done
  die "主机没有 docker compose 插件，包里也没有 bin/docker-compose"
}
dc() { local c; c=$(compose_bin); $c -f "$H/app/compose/docker-compose.yml" --env-file "$H/env" --env-file "$H/secrets.env" "$@"; }
getenv() { sed -n "s/^$1=//p" "$H/env" | tail -1; }
setenv() { if grep -q "^$1=" "$H/env"; then sed -i "s|^$1=.*|$1=$2|" "$H/env"; else echo "$1=$2" >> "$H/env"; fi; }
getsecret() { sed -n "s/^$1=//p" "$H/secrets.env" | tail -1; }
rand() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
# MANIFEST.json 每行一个 "键": "值"
manifest() { sed -n 's/^ *"'"$1"'": *"\(.*\)",\{0,1\} *$/\1/p' "$HERE/MANIFEST.json" | head -1; }
need_bundle() { if [ ! -f "$HERE/MANIFEST.json" ] || [ ! -d "$HERE/images" ]; then die "这个命令要在解开的离线包目录里跑（找不到 MANIFEST.json）"; fi; }
need_installed() { if [ ! -f "$H/env" ] || [ ! -f "$H/secrets.env" ]; then die "$H 里还没有装过（没有 env）。先跑 install，或用 --home 指到安装目录"; fi; }

check() {
  local bad=0 mem disk c b p
  if [ "$(uname -m)" = x86_64 ]; then echo "PASS 架构 x86_64"; else echo "FAIL 架构是 $(uname -m)，镜像只有 x86_64 的"; bad=1; fi
  if docker info >/dev/null 2>&1; then echo "PASS docker 可用：$(docker version --format '{{.Server.Version}}')"
  else echo "FAIL docker 不可用（没装、没启动，或当前用户没有权限；试试 sudo）"; bad=1; fi
  if c=$(compose_bin 2>/dev/null); then echo "PASS compose：$($c version --short 2>/dev/null || echo 可用)"; else echo "FAIL 没有可用的 docker compose"; bad=1; fi
  mem=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)
  if [ "$mem" -ge 7000 ]; then echo "PASS 内存 ${mem} MB"
  elif [ "$mem" -ge 3500 ]; then echo "WARN 内存 ${mem} MB：够最低配置（约 30 路同时回答），建议 8 GB"
  else echo "FAIL 内存 ${mem} MB，最低要 4 GB"; bad=1; fi
  mkdir -p "$H" 2>/dev/null || true
  disk=$(df -Pk "$H" 2>/dev/null | awk 'NR==2 {printf "%d", $4/1024}' || true)
  if [ "${disk:-0}" -ge 20000 ]; then echo "PASS $H 所在磁盘可用 ${disk} MB"
  elif [ "${disk:-0}" -ge 6000 ]; then echo "WARN $H 所在磁盘可用 ${disk} MB：能装，但会话和附件只增不减，建议 40 GB 以上"
  else echo "FAIL $H 所在磁盘可用 ${disk:-?} MB，至少要 6 GB"; bad=1; fi
  if [ ! -f "$H/env" ]; then
    for b in "$WEB_BIND" "$API_BIND"; do
      p=${b##*:}
      if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then echo "FAIL 端口 $p 已被占用（用 --web-bind / --api-bind 换一个）"; bad=1; else echo "PASS 端口 $p 空闲"; fi
    done
  fi
  return $bad
}

load_images() {
  local f
  say "核对校验值"; (cd "$HERE" && sha256sum -c --quiet SHA256SUMS) || die "包不完整或被改过，重新传"
  say "载入镜像（约 1 分钟）"
  for f in "$HERE"/images/*.tar.gz; do gunzip -c "$f" | docker load | tail -1; done
}
put_release() { # 把包里的插件版本目录解到数据目录；已经在的不覆盖
  local rel dst; rel=$(manifest release); [ -n "$rel" ] || die "MANIFEST.json 里没有 release"
  dst="$H/data/releases/$rel"
  if [ -d "$dst/web/node_modules" ]; then echo "插件版本目录 $rel 已存在，不覆盖"; return; fi
  say "解开插件版本目录 $rel"
  # 借镜像里的 root 来解包和改属主（运行用户是 uid 1000）：数据目录首次启动后属主已经是 1000，主机上跑脚本的不一定是 root
  mkdir -p "$H/data"
  docker run --rm --network none -u 0 -v "$H/data:/d" -v "$HERE/release:/src:ro" --entrypoint sh "$(manifest image)" -c \
    'mkdir -p "/d/releases/$1" && tar -xzf "/src/$1.tar.gz" -C "/d/releases/$1" && chown 1000:1000 /d/releases && chown -R 1000:1000 "/d/releases/$1"' sh "$rel"
}
put_app() { # compose 文件、登录代理代码、自测脚本、本脚本、compose 可执行文件
  rm -rf "$H/app.new"; mkdir -p "$H/app.new" "$H/bin"
  cp -r "$HERE/compose" "$HERE/web-auth" "$HERE/selftest" "$H/app.new/"; cp "$HERE/MANIFEST.json" "$HERE/deploy.patch.yml" "$H/app.new/"
  if [ -d "$H/app" ]; then rm -rf "$H/app.prev"; mv "$H/app" "$H/app.prev"; fi
  mv "$H/app.new" "$H/app"
  if [ -f "$HERE/bin/docker-compose" ]; then cp "$HERE/bin/docker-compose" "$H/bin/"; chmod 755 "$H/bin/docker-compose"; fi
  if [ "$HERE" != "$H" ]; then cp "$HERE/install.sh" "$H/install.sh"; fi
  chmod 755 "$H/install.sh"
}
wait_up() {
  say "等服务就绪"
  local i s
  for i in $(seq 1 60); do
    s=$(dc ps --format '{{.Service}}={{.Health}}' 2>/dev/null | tr '\n' ' ')
    case "$s" in *dsh=healthy*web-auth=healthy*|*web-auth=healthy*dsh=healthy*) echo "就绪：$s"; return 0 ;; esac
    sleep 3
  done
  dc ps; dc logs --tail 40 dsh | cut -c1-300; die "3 分钟内没有就绪，看上面的日志"
}

users_sync() { # 账号表 users.csv（明文口令，权限 600）→ secrets/users.json（scrypt 哈希），登录代理 15 秒内自动重读
  mkdir -p "$H/secrets"
  docker run --rm -i --network none --entrypoint node "$(getenv DSH_SERVE_IMAGE)" -e '
const c=require("crypto");let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const out={};
for(const r of s.split("\n").slice(1).filter(Boolean)){const i=r.indexOf(","),j=r.indexOf(",",i+1);const u=r.slice(0,i),p=r.slice(i+1,j);
const salt=c.randomBytes(16);const h=c.scryptSync(p.normalize("NFKC"),salt,64,{N:16384,r:8,p:1});
out[u]=["scrypt",16384,8,1,salt.toString("base64url"),h.toString("base64url")].join("$");}
process.stdout.write(JSON.stringify(out));});' < "$H/users.csv" > "$H/secrets/users.json.tmp"
  cat "$H/secrets/users.json.tmp" > "$H/secrets/users.json"; rm -f "$H/secrets/users.json.tmp"; chmod 644 "$H/secrets/users.json"
}
genpw() { local s; s=$(head -c 256 /dev/urandom | tr -dc 'A-HJ-NP-Za-km-z2-9'); echo "${s:0:16}"; }
user() {
  need_installed
  local act="${1:-}" u="${2:-}" note="${3:-}" csv="$H/users.csv" pw
  if [ ! -f "$csv" ]; then echo "user,password,created,note" > "$csv"; chmod 600 "$csv"; fi
  has() { awk -F, -v u="$1" 'NR>1 && $1==u {f=1} END {exit !f}' "$csv"; }
  case "$act" in
    list) awk -F, 'NR>1 {print $1 "\t" $3 "\t" $4}' "$csv" ;;
    add) [[ "$u" =~ ^[A-Za-z0-9._@-]{2,64}$ ]] || die "账号只能用字母、数字、. _ - @，2～64 位"
      if has "$u"; then die "账号 $u 已存在"; fi
      pw=$(genpw); echo "$u,$pw,$(date +%F),${note//,/ }" >> "$csv"; users_sync
      echo "账号 $u  密码 $pw  （以后用 user show 查）" ;;
    reset) has "$u" || die "没有账号 $u"; pw=$(genpw)
      awk -F, -v OFS=, -v u="$u" -v p="$pw" 'NR>1 && $1==u {$2=p} {print}' "$csv" > "$csv.tmp"; cat "$csv.tmp" > "$csv"; rm -f "$csv.tmp"
      users_sync; echo "账号 $u  新密码 $pw" ;;
    del) has "$u" || die "没有账号 $u"
      awk -F, -v u="$u" 'NR==1 || $1!=u' "$csv" > "$csv.tmp"; cat "$csv.tmp" > "$csv"; rm -f "$csv.tmp"; users_sync; echo "已删除 $u" ;;
    show) has "$u" || die "没有账号 $u"; awk -F, -v u="$u" 'NR>1 && $1==u {print "账号 " $1 "  密码 " $2}' "$csv" ;;
    *) die "用法：user add|reset|del|show <账号> [备注] ｜ user list" ;;
  esac
}

selftest() {
  need_installed
  local bad=0 key code
  key=$(getsecret DSH_SERVE_CLIENT_API_KEY)
  t() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1（期望 $2，实际 $3）"; bad=1; fi; }
  # 都在容器里发请求：不依赖主机上有没有 curl，也不受端口绑在哪的影响
  req() { dc exec -T dsh node -e 'fetch(process.argv[1],{headers:process.argv[2]?{authorization:"Bearer "+process.argv[2]}:{}}).then(r=>console.log(r.status),()=>console.log("连不上"))' "$@"; }
  t "client-api 带 key 返回 200" 200 "$(req http://dsh-0:3080/v1/parameters "$key")"
  t "client-api 不带 key 返回 401" 401 "$(req http://dsh-0:3080/v1/parameters)"
  t "不经登录代理进不了工作台" 401 "$(req http://dsh-0:3080/api/)"
  t "登录代理：没登录返回 401" 401 "$(req http://web-auth:8080/)"
  t "登录代理：/v1/ 一律 403" 403 "$(req http://web-auth:8080/v1/parameters "$key")"
  code=$(dc exec -T dsh sh -c 'f=$(ls -t /data/dsh/logs/ops-*.jsonl 2>/dev/null | head -1); [ -n "$f" ] && grep "\"event\":\"plugins\"" "$f" | tail -1 | sed -n "s/.*\"failed\":\([0-9]*\).*/\1/p"' || true)
  t "插件加载失败数为 0" 0 "${code:-没有运维日志}"
  if [ -n "$(getenv COMPOSE_PROFILES)" ]; then
    code=$(dc exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select count(*) from information_schema.tables where table_name in (\$\$sessions\$\$,\$\$session_events\$\$,\$\$client_api_conversations\$\$,\$\$client_api_files\$\$)"' 2>/dev/null || echo 连不上)
    t "会话库里 4 张表都已建好" 4 "$code"
  fi
  code=$(dc exec -T dsh sh -c 'stat -c %u /data/dsh /workspace /home/node | sort -u | tr "\n" " "')
  t "数据目录、工作目录、主目录的属主是运行用户" "1000 " "$code"
  if dc exec -T dsh sh -c 'POD_IP=$(hostname -i | cut -d" " -f1) exec node --input-type=module -' < "$H/app/selftest/upload-selftest.mjs" > "$H/selftest-upload.log" 2>&1; then echo "PASS 上传自测（一张图、一个文本文件）"
  else echo "FAIL 上传自测，日志 $H/selftest-upload.log："; tail -5 "$H/selftest-upload.log"; bad=1; fi
  if [ "$bad" = 0 ]; then echo "自测全部通过"; else echo "自测有失败项"; return 1; fi
}

install() {
  need_bundle
  if [ -f "$H/env" ]; then die "$H 已经装过。升级用 upgrade；要重装先 down 再把 $H 挪走"; fi
  check || die "装前检查没过"
  mkdir -p "$H/data" "$H/secrets"; chmod 700 "$H"
  load_images; put_app
  local host pubhost; host=$(hostname)
  [ -n "$PUBLIC_URL" ] || PUBLIC_URL="http://$host:${WEB_BIND##*:}/"
  [ -n "$TZ_NAME" ] || TZ_NAME=$(cat /etc/timezone 2>/dev/null || timedatectl show -p Timezone --value 2>/dev/null || echo UTC)
  pubhost=${PUBLIC_URL#*://}; pubhost=${pubhost%%/*}
  say "生成配置 $H/env 和密钥 $H/secrets.env"
  cat > "$H/env" <<E
# DSH Serve 单主机部署参数，由 install.sh 生成；各项说明见 app/compose/env.example。改完跑 install.sh up 生效
DSH_SERVE_PROJECT=dsh-serve
COMPOSE_PROFILES=local-pg
DSH_SERVE_IMAGE=$(manifest image)
DSH_SERVE_PG_IMAGE=$(manifest pgImage)
DSH_SERVE_DATA_DIR=$H/data
DSH_SERVE_SECRETS_DIR=$H/secrets
DSH_SERVE_RELEASE=$(manifest release)
DSH_SERVE_PUBLIC_HOST=$pubhost
DSH_SERVE_PUBLIC_URL=$PUBLIC_URL
DSH_SERVE_EXTRA_TRUSTED_HOSTS=
DSH_SERVE_WEB_BIND=$WEB_BIND
DSH_SERVE_WEB_AUTH_COOKIE_SECURE=1
DSH_SERVE_API_BIND=$API_BIND
DSH_SERVE_SESSION_PG_HOST=postgres
DSH_SERVE_SESSION_PG_PORT=5432
DSH_SERVE_SESSION_PG_USER=dsh_serve
DSH_SERVE_SESSION_PG_DATABASE=dsh_serve
DSH_SERVE_TZ=$TZ_NAME
DSH_SERVE_CPU_LIMIT=2
DSH_SERVE_MEMORY_LIMIT=3g
DSH_SERVE_NODE_HEAP_MB=2048
DSH_SERVE_PG_MEMORY_LIMIT=1g
DSH_SERVE_LLM_KEY_ENV=LLM_API_KEY
DSH_SERVE_NETWORK_INTERNAL=false
E
  ( umask 077; cat > "$H/secrets.env" <<E
# 密钥，由 install.sh 生成，权限 600。模型 key 自己填（DSH_SERVE_LLM_API_KEY），填完跑 install.sh up
DSH_SERVE_CLIENT_API_KEY=$(rand 24)
DSH_SERVE_PROXY_KEY=$(rand 24)
DSH_SERVE_WEB_SESSION_KEY=$(rand 24)
DSH_SERVE_SESSION_PG_PASSWORD=$(rand 16)
DSH_SERVE_LLM_API_KEY=
E
  )
  echo '{}' > "$H/secrets/users.json"; chmod 644 "$H/secrets/users.json"
  put_release
  say "起服务"; dc up -d
  wait_up; selftest || true
  cat <<E

装好了。安装目录 $H
  工作台        $PUBLIC_URL        先建登录账号：$H/install.sh user add <账号>
  client-api    http://$API_BIND/v1   Bearer key 在 $H/secrets.env 的 DSH_SERVE_CLIENT_API_KEY
  还要做的      1. 登录工作台「设置 → 模型」加模型提供商；key 填进 secrets.env 的 DSH_SERVE_LLM_API_KEY 后跑 install.sh up
                2. 备份整个 $H（含 data/pg）；库另外可以进 postgres 容器 pg_dump
E
}

upgrade() {
  need_bundle; need_installed
  local old_img old_rel new_img new_rel
  old_img=$(getenv DSH_SERVE_IMAGE); old_rel=$(getenv DSH_SERVE_RELEASE); new_img=$(manifest image); new_rel=$(manifest release)
  echo "镜像      $old_img → $new_img"; echo "插件版本  $old_rel → $new_rel"
  if [ "$old_img" = "$new_img" ] && [ "$old_rel" = "$new_rel" ]; then echo "和现在装的一样，不用升级"; return; fi
  load_images; put_release
  # 模型提供商、各插件的配置（网页「设置」里改的）存在版本目录的 cordis.patch.yml 里，要带到新目录；
  # 在网页上装的插件也在旧目录里，新包里没有的话升级后就没了：列出来并停下，确认不要了再加 --force
  local extra
  extra=$(docker run --rm --network none -v "$H/data/releases:/r:ro" --entrypoint node "$new_img" -e '
const d=(v)=>Object.keys(require("/r/"+v+"/web/package.json").dependencies||{});
const n=new Set(d(process.argv[2]));console.log(d(process.argv[1]).filter(x=>!n.has(x)).join(" "))' "$old_rel" "$new_rel")
  if [ -n "$extra" ]; then
    echo "现在装着、新包里没有的插件：$extra"
    case " ${ARGS[*]:-} " in *" --force "*) echo "加了 --force：继续，升级后这些插件要重新装" ;;
      *) die "升级会丢掉上面这些插件。让出包的人把它们预装进新包，或者加 --force 继续（升级后在工作台的 /plugin-pack/ 页面把插件离线包再上传安装一次）" ;; esac
  fi
  if [ "$old_rel" != "$new_rel" ]; then
    docker run --rm --network none -u 1000 -v "$H/data/releases:/r" --entrypoint sh "$new_img" -c \
      'o="/r/$1/web/cordis.patch.yml"; n="/r/$2/web/cordis.patch.yml"; if [ -f "$o" ]; then [ -f "$n.bundle" ] || cp "$n" "$n.bundle"; cp "$o" "$n"; fi' sh "$old_rel" "$new_rel"
    echo "已把站点配置（模型提供商、插件配置）带到新版本目录"
  fi
  cp "$H/env" "$H/env.prev"; put_app
  setenv DSH_SERVE_IMAGE "$new_img"; setenv DSH_SERVE_PG_IMAGE "$(manifest pgImage)"; setenv DSH_SERVE_RELEASE "$new_rel"
  say "重启（约半分钟，期间正在生成的回答会断）"; dc up -d
  wait_up; selftest || echo "自测没过：可以 install.sh rollback 退回 $old_rel"
}
rollback() {
  need_installed
  if [ ! -f "$H/env.prev" ] || [ ! -d "$H/app.prev" ]; then die "没有上一个版本可退（只保留升级前的那一个）"; fi
  echo "退回：镜像 $(sed -n 's/^DSH_SERVE_IMAGE=//p' "$H/env.prev")，插件版本 $(sed -n 's/^DSH_SERVE_RELEASE=//p' "$H/env.prev")"
  mv "$H/env" "$H/env.new"; mv "$H/env.prev" "$H/env"; mv "$H/env.new" "$H/env.prev"
  mv "$H/app" "$H/app.new"; mv "$H/app.prev" "$H/app"; mv "$H/app.new" "$H/app.prev"
  dc up -d; wait_up; selftest || true
}

case "$CMD" in
  check) check ;;
  install) install ;;
  upgrade) upgrade ;;
  rollback) rollback ;;
  user) user "${ARGS[@]:-}" ;;
  selftest) selftest ;;
  status) need_installed; dc ps; echo; sed -n 's/^DSH_SERVE_\(IMAGE\|RELEASE\|PUBLIC_URL\|WEB_BIND\|API_BIND\)=/\1  /p' "$H/env" ;;
  logs) need_installed; dc logs --tail 200 "${ARGS[@]:-}" ;;
  restart) need_installed; dc restart dsh web-auth; wait_up ;;
  down) need_installed; dc down ;;
  up) need_installed; dc up -d; wait_up ;;
  *) sed -n 2,17p "$0"; exit 2 ;;
esac
