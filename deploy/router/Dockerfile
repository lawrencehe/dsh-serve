# 用户路由组件的镜像（和 dsh 镜像分开：dsh 镜像只装官方 npm 包，路由组件是本仓库的源码）。
# 构建上下文是仓库根目录：
#   docker build -f deploy/router/Dockerfile -t <镜像地址> .
# 只带编译产物 router/lib 和运行依赖 pg；lib 是提交进仓库的构建产物（node scripts/check.mjs 核对它和 src 一致）。
# 未验证：还没有在真实集群上构建和运行过。
ARG NODE_IMAGE=node:24-bookworm
FROM ${NODE_IMAGE}-slim
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
COPY router/package.json router/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry "$NPM_REGISTRY" && npm cache clean --force
COPY router/lib ./lib
ENV NODE_ENV=production
USER node
EXPOSE 8080
# 进程自己处理 SIGTERM：停止接新连接，等在途请求（含 SSE）结束再退出
CMD ["node", "lib/server.js"]
