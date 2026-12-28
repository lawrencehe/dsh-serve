#!/usr/bin/env bash
# 出 DSH Serve 单主机离线包。在能联网的构建机上跑（要 docker、node、npm、git；架构 x86_64）。
# 产出一个 tar：目标主机上解开后跑里面的 install.sh，全程不需要联网。
#
#   pack.sh --out <目录> --pnpm <pnpm 版本> [选项]
#       --pnpm <版本>        必填：和 dsh 上游 package.json 的 packageManager 一致，升级 dsh 时一起核对
#       --release <名字>     插件版本目录的名字，默认 r<日期>-<提交号前 7 位>
#       --pg-image <镜像>    默认 postgres:18-alpine
#       --image <镜像名>     dsh 镜像的名字，默认 dsh-serve:<dsh 版本>
#       --skip-build         镜像已经在本机，不重新构建
#       --compose-bin <文件> 放进包里的 docker compose 可执行文件，默认取本机 docker 的插件；给空串则不带
#       --extra-plugin <tgz> 额外预装一个插件包（npm pack 出来的 tgz），可重复；默认只装 package.json 里 dshServe.installOrder 列的
# 包里有什么见 README.md「离线包」。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
die() { echo "错误：$*" >&2; exit 1; }
say() { echo "== $*"; }
OUT=""; PNPM="${DSH_SERVE_PNPM_VERSION:-}"; REL=""; PG_IMAGE=postgres:18-alpine; IMAGE=""; BUILD=1; EXTRA=()
COMPOSE_BIN=/usr/libexec/docker/cli-plugins/docker-compose
while [ $# -gt 0 ]; do case "$1" in
  --out) OUT=${2:?}; shift 2 ;; --pnpm) PNPM=${2:?}; shift 2 ;; --release) REL=${2:?}; shift 2 ;;
  --pg-image) PG_IMAGE=${2:?}; shift 2 ;; --image) IMAGE=${2:?}; shift 2 ;; --skip-build) BUILD=0; shift ;;
  --compose-bin) COMPOSE_BIN=${2-}; shift 2 ;; --extra-plugin) EXTRA+=("${2:?}"); shift 2 ;;
  *) die "不认识的参数 $1" ;;
esac; done
[ -n "$OUT" ] || { sed -n 2,13p "$0"; exit 2; }
[ "$(uname -m)" = x86_64 ] || die "只能在 x86_64 上打包（镜像和 compose 可执行文件都是这个架构）"
DSH_VERSION=$(node -p "require('$ROOT/package.json').dshServe.dshVersion")
ORDER=$(node -p "require('$ROOT/package.json').dshServe.installOrder.join(' ')")
COMMIT=$(git -C "$ROOT" rev-parse HEAD); [ -z "$(git -C "$ROOT" status --porcelain)" ] || COMMIT="$COMMIT-dirty"
[ -n "$REL" ] || REL="r$(date -u +%Y%m%d)-${COMMIT:0:7}"
[ -n "$IMAGE" ] || IMAGE="dsh-serve:$DSH_VERSION"
NAME="dsh-serve-single-host-$DSH_VERSION-$REL"
mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"; B="$OUT/$NAME"
[ ! -e "$B" ] || die "$B 已存在，先删掉或换 --release"
mkdir -p "$B/images" "$B/release" "$B/bin" "$B/compose" "$B/web-auth" "$B/selftest"
WORK=$(mktemp -d "$OUT/.pack.XXXXXX")
cleanup() { docker run --rm --network none -u 0 --entrypoint rm -v "$WORK:/w" "$IMAGE" -rf /w/home /w/rel 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

if [ "$BUILD" = 1 ]; then
  [ -n "$PNPM" ] || die "缺 --pnpm（和 dsh 上游的 packageManager 一致）"
  say "[1/6] 构建镜像 $IMAGE（dsh $DSH_VERSION）"
  chmod 755 "$ROOT/deploy/entrypoint.sh"
  docker build --platform linux/amd64 --build-arg DSH_VERSION="$DSH_VERSION" --build-arg PNPM_VERSION="$PNPM" \
    ${DSH_SERVE_NODE_IMAGE:+--build-arg NODE_IMAGE="$DSH_SERVE_NODE_IMAGE"} ${DSH_SERVE_NPM_REGISTRY:+--build-arg NPM_REGISTRY="$DSH_SERVE_NPM_REGISTRY"} \
    -t "$IMAGE" -f "$ROOT/deploy/Dockerfile" "$ROOT/deploy" >/dev/null
else say "[1/6] 用本机已有的镜像 $IMAGE"; fi
[ "$(docker run --rm --network none --entrypoint dsh "$IMAGE" --version)" = "$DSH_VERSION" ] || die "镜像里的 dsh 不是 $DSH_VERSION"

say "[2/6] 预装插件到版本目录 $REL：$ORDER"
mkdir -p "$WORK/home" "$WORK/rel/web" "$WORK/rel/local-plugins/packs"
PACKS=""; PLUGINS=""
for d in $ORDER; do
  f=$(cd "$ROOT/plugins/$d" && npm pack --silent --ignore-scripts --pack-destination "$WORK/rel/local-plugins/packs")
  PACKS="$PACKS $f"; PLUGINS="$PLUGINS${PLUGINS:+, }$(node -p "const p=require('$ROOT/plugins/$d/package.json');p.name+'@'+p.version")"
done
for f in "${EXTRA[@]:-}"; do [ -n "$f" ] || continue; cp "$f" "$WORK/rel/local-plugins/packs/"; PACKS="$PACKS $(basename "$f")"; PLUGINS="$PLUGINS, $(basename "$f" .tgz)"; done
docker run --rm --network none -u 0 --entrypoint chown -v "$WORK:/w" "$IMAGE" -R 1000:1000 /w/home /w/rel
# 挂载方式和运行时一样：包的路径会写进 profile 的 package.json，必须是运行时也存在的路径
docker run --rm -v "$WORK/home:/data/dsh" -v "$WORK/rel/web:/data/dsh/profiles/web" -v "$WORK/rel/local-plugins:/data/dsh/local-plugins" \
  --entrypoint sh "$IMAGE" -c 'cd /tmp && for p in '"$PACKS"'; do dsh plugin --profile web add /data/dsh/local-plugins/packs/$p >/tmp/add.log 2>&1 || { cat /tmp/add.log; exit 1; }; done; dsh plugin --profile web list | tail -n +5'
docker run --rm --network none --entrypoint tar -v "$WORK/rel:/r:ro" "$IMAGE" -czf - -C /r web local-plugins > "$B/release/$REL.tar.gz"

say "[3/6] 导出镜像"
docker image inspect "$PG_IMAGE" >/dev/null 2>&1 || docker pull -q "$PG_IMAGE"
docker save "$IMAGE" | gzip -6 > "$B/images/dsh.tar.gz"
docker save "$PG_IMAGE" | gzip -6 > "$B/images/postgres.tar.gz"

say "[4/6] 脚本和配置"
cp "$HERE/docker-compose.yml" "$HERE/env.example" "$B/compose/"; cp "$ROOT/deploy/deploy.patch.yml" "$B/"
cp "$ROOT/deploy/web-auth/proxy.mjs" "$B/web-auth/"
cp "$ROOT/deploy/acceptance/selftest/"{upload-selftest.mjs,pg-selftest.mjs,pg-selftest.sh} "$B/selftest/"; chmod 755 "$B/selftest/pg-selftest.sh"
cp "$HERE/install.sh" "$B/"; chmod 755 "$B/install.sh"; cp "$HERE/BUNDLE-README.md" "$B/README.md"
COMPOSE_VER="主机自带"
if [ -n "$COMPOSE_BIN" ]; then
  [ -x "$COMPOSE_BIN" ] || die "找不到 docker compose 可执行文件 $COMPOSE_BIN（用 --compose-bin 指定，或给空串不带）"
  cp "$COMPOSE_BIN" "$B/bin/docker-compose"; chmod 755 "$B/bin/docker-compose"; COMPOSE_VER=$("$B/bin/docker-compose" version --short)
fi

say "[5/6] 版本清单和校验值"
cat > "$B/MANIFEST.json" <<M
{
  "bundle": "$NAME",
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "dshVersion": "$DSH_VERSION",
  "image": "$IMAGE",
  "pgImage": "$PG_IMAGE",
  "release": "$REL",
  "commit": "$COMMIT",
  "plugins": "$PLUGINS",
  "compose": "$COMPOSE_VER"
}
M
(cd "$B" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)

say "[6/6] 打成一个文件"
tar -cf "$OUT/$NAME.tar" -C "$OUT" "$NAME"
(cd "$OUT" && sha256sum "$NAME.tar" > "$NAME.tar.sha256")
echo; cat "$B/MANIFEST.json"; echo; du -sh "$B"/images/* "$B"/release/* "$B"/bin/* 2>/dev/null; ls -la "$OUT/$NAME.tar"; cat "$OUT/$NAME.tar.sha256"
