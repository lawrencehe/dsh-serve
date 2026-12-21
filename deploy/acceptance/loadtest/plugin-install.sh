#!/bin/sh
# 在 Pod 里跑（nas-startup.sh plugin）：量 NAS 上复制版本目录、卸载和重装一个本地插件的耗时，并确认装完还能启动。
# 读容器环境变量 DSH_HOME、BENCH_PLUGIN（包名）、BENCH_PLUGIN_DIR（local-plugins 下的目录名）、BENCH_SCOPE（包名的 @scope）。
cd /tmp; H=$DSH_HOME; P=$H/profiles/web; N=$BENCH_PLUGIN; L=$H/local-plugins/$BENCH_PLUGIN_DIR; bad=0
[ -n "$H" ] && [ -n "$N" ] && [ -n "$BENCH_PLUGIN_DIR" ] && [ -n "$BENCH_SCOPE" ] || { echo '缺 DSH_HOME / BENCH_PLUGIN / BENCH_PLUGIN_DIR / BENCH_SCOPE'; exit 1; }
[ -f "$L/package.json" ] || { echo "local-plugins 里没有 $BENCH_PLUGIN_DIR：这项测试要求它是按 file: 装的本地插件"; exit 1; }
step() { name=$1; shift; s=$(date +%s%N); timeout 400 "$@" >/tmp/out 2>&1; rc=$?; echo "STEP $name exit=$rc $(( ($(date +%s%N)-s)/1000000 ))ms"; [ $rc = 0 ] || { bad=1; tail -c 1500 /tmp/out; }; }
git_pkgs() { grep -c 'git+' "$P/package.json"; }
rm -rf "$H/copy-test" "$H/.pnpm-store"
echo "git 插件数（装前） $(git_pkgs)"
step 复制版本目录 cp -a "$P" "$H/copy-test"
step 卸载 dsh plugin --profile web remove "$N"
[ ! -e "$P/node_modules/$N" ] || { echo '卸载后目录还在'; bad=1; }
step 重装（pnpm仓库为空） dsh plugin --profile web add "file:$L"
step 再卸载 dsh plugin --profile web remove "$N"
step 再重装（pnpm仓库已有） dsh plugin --profile web add "file:$L"
[ -f "$P/node_modules/$N/package.json" ] || { echo '重装后没有插件目录'; bad=1; }
echo "git 插件数（装后） $(git_pkgs)"; for d in "$P/node_modules/$BENCH_SCOPE"/*; do [ -f "$d/package.json" ] || { echo "缺 $d"; bad=1; }; done
du -sh "$H/.pnpm-store" 2>/dev/null
rm -rf "$H/copy-test"
node /lt/startup.mjs nas 1 || bad=1
exit $bad
