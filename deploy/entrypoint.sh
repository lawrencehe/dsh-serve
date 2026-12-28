#!/bin/sh
# dsh web 不接受 0.0.0.0，只能绑一个具体地址：K8S 里用 Downward API 注入的 POD_IP，本地 docker 用 hostname -i。
# kubectl port-forward 进 Pod 后连的是 127.0.0.1，所以再起一个回环转发 127.0.0.1:PORT → POD_IP:PORT（用镜像自带的 node，无额外依赖）。
set -eu
# dsh 的凭据插件拒绝读权限过宽的 .credentials.yaml（K8S fsGroup 递归改权限会把它改成 660，结果是全站 401），启动前收紧
[ -f "${DSH_HOME:-$HOME/.dsh}/.credentials.yaml" ] && chmod 600 "${DSH_HOME:-$HOME/.dsh}/.credentials.yaml"
# >>> plugin-pack
# 插件离线包（plugins/plugin-pack）：有等着生效的安装或退回、上次换到一半、或上次换上的包没被确认时，在 dsh 启动前把插件目录换好。
# 脚本用已装插件里带的那份（node 先把它读进内存再执行，换目录不影响它）；换到一半时它可能在 out / in / prev 里，依次找。
# 没装这个插件、或从没用过这个功能（没有 state.json）时什么都不做。出错不拦启动。
PLUGIN_PACK_PROFILE="${DSH_HOME:-$HOME/.dsh}/profiles/${DSH_SERVE_PLUGIN_PACK_PROFILE:-web}"
if [ -f "$PLUGIN_PACK_PROFILE/.plugin-pack/state.json" ]; then
  for d in "$PLUGIN_PACK_PROFILE" "$PLUGIN_PACK_PROFILE/.plugin-pack/out" "$PLUGIN_PACK_PROFILE/.plugin-pack/in" "$PLUGIN_PACK_PROFILE/.plugin-pack/prev"; do
    f="$d/node_modules/@dsh-serve/dsh-plugin-plugin-pack/lib/apply.mjs"
    if [ -f "$f" ]; then node "$f" || true; break; fi
  done
fi
# <<< plugin-pack
HOST_IP="${POD_IP:-$(hostname -i | awk '{print $1}')}"
PORT="${DSH_PORT:?镜像或清单里要有 DSH_PORT}"
case "$HOST_IP" in
  127.*|::1) ;;
  *) node -e '
const net = require("net"); const [ip, port] = process.argv.slice(1);
net.createServer(c => { const u = net.connect(+port, ip); c.pipe(u).pipe(c);
  const end = () => { c.destroy(); u.destroy(); }; c.on("error", end); u.on("error", end); })
 .listen(+port, "127.0.0.1");' "$HOST_IP" "$PORT" & ;;
esac
# 参数顺序有讲究：--patch 是全局参数，必须放在 --host 等 web 专用参数之前；
# 一旦出现 web 专用参数，后面的参数都交给 web 子命令解析，--patch 会报 unknown option，容器起不来。
set --
# 部署方补丁（K8S ConfigMap 挂到 /etc/dsh/，如 deploy.patch.yml：默认模型、关外发插件、超时、Cookie）
for f in /etc/dsh/*.patch.yml; do [ -f "$f" ] && set -- "$@" --patch "$f"; done
set -- "$@" --host "$HOST_IP" --port "$PORT" --no-open
# DSH_PUBLIC_URL：经 HTTPS 反向代理（Ingress）对外时的入口，影响日志里打印的登录链接
[ -n "${DSH_PUBLIC_URL:-}" ] && set -- "$@" --public-url "$DSH_PUBLIC_URL"
# DSH_TRUSTED_HOSTS：空格分隔，经 Service 名或 kubectl port-forward 访问时要放进 /api 信任名单
for h in ${DSH_TRUSTED_HOSTS:-}; do set -- "$@" --trusted-host "$h"; done
exec dsh --profile web "$@"
