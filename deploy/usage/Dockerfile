# 经营数据统计服务的镜像。构建上下文是仓库根目录：
#   docker build -f deploy/usage/Dockerfile -t <镜像地址> .
# 只带编译产物 usage/lib、页面和运行依赖 pg；lib 是提交进仓库的构建产物（node scripts/check.mjs 核对它和 src 一致）。
ARG NODE_IMAGE=node:24-bookworm
FROM ${NODE_IMAGE}-slim
ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app
COPY usage/package.json usage/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry "$NPM_REGISTRY" && npm cache clean --force
COPY usage/page.html ./
COPY usage/lib ./lib
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "lib/server.js"]
