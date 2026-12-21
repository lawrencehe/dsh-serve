# dsh（DeepSeek Harness）镜像：安装官方发布的 npm 包 @deepseek-ai/dsh。用 build.sh 构建，参数都从环境文件传进来。
# 不从源码构建：源码镜像带着整个 monorepo 的开发依赖、桌面端和 pnpm 缓存，有好几 GB，首次拉取可能把节点磁盘打到 DiskPressure。
# 构建机要能访问基础镜像仓库和 npm 源。
ARG NODE_IMAGE=node:24-bookworm

FROM ${NODE_IMAGE} AS install
ARG DSH_VERSION
ARG NPM_REGISTRY=https://registry.npmjs.org
# 瘦身：删掉用不到的可选平台二进制包。它们都是上层包的 optionalDependencies，缺了只是对应功能不可用：
#   @deepseek-ai/libreoffice-kit-linux-x64-glibc  约 244 MB  网页端预览 Word / Excel / PPT
#   sherpa-onnx-linux-x64                          约 32 MB   本地语音识别 / 合成
# 要加回来：构建时 --build-arg DSH_PRUNE= （置空）。git 不删：插件市场 / 插件管理器、工作区改动对比要用。
ARG DSH_PRUNE="@deepseek-ai/libreoffice-kit-linux-x64-glibc sherpa-onnx-linux-x64"
# 依赖里的原生模块（node-pty 等）可能要现场编译，所以安装阶段用带编译工具的完整版镜像
RUN test -n "$DSH_VERSION" \
 && npm install -g --prefix /opt/dsh --registry "$NPM_REGISTRY" --no-fund --no-audit "@deepseek-ai/dsh@${DSH_VERSION}" \
 && npm cache clean --force \
 && for p in $DSH_PRUNE; do rm -rf "/opt/dsh/lib/node_modules/@deepseek-ai/dsh/node_modules/$p"; done \
 && /opt/dsh/bin/dsh --version

FROM ${NODE_IMAGE}-slim
ARG DSH_VERSION
# 插件管理器装 / 卸插件调用 pnpm add / remove，不在 PATH 上会报 spawn pnpm ENOENT；
# 版本跟 dsh 上游 package.json 的 packageManager 一致，升级 dsh 时一起核对
ARG PNPM_VERSION
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG TZ=UTC
# 容器内路径：和环境文件里的 DSH_SERVE_DSH_HOME / DSH_SERVE_WORKSPACE_DIR / DSH_SERVE_PORT 一致（build.sh 传入）
ARG DSH_HOME=/data/dsh
ARG WORKSPACE_DIR=/workspace
ARG DSH_PORT=3080
LABEL org.opencontainers.image.version="${DSH_VERSION}"
# openssh-client：插件管理器从私有 Git 仓库装插件走 git+ssh（只读 deploy key），没有它会报 cannot run ssh
RUN test -n "$PNPM_VERSION" \
 && apt-get update && apt-get install -y --no-install-recommends tini ca-certificates git openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --registry "$NPM_REGISTRY" --no-fund --no-audit "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force && pnpm --version \
 && mkdir -p "$WORKSPACE_DIR" "$DSH_HOME" && chown node:node "$WORKSPACE_DIR" "$DSH_HOME"
COPY --from=install /opt/dsh /opt/dsh
COPY entrypoint.sh /opt/dsh-entrypoint.sh
# pnpm 仓库放在数据目录里：放容器磁盘的话每次重启都要重新下载全部依赖
ENV PATH=/opt/dsh/bin:$PATH \
    TZ=${TZ} \
    HOME=/home/node \
    DSH_HOME=${DSH_HOME} \
    DSH_PORT=${DSH_PORT} \
    DSH_VERSION=${DSH_VERSION} \
    npm_config_store_dir=${DSH_HOME}/.pnpm-store \
    pnpm_config_store_dir=${DSH_HOME}/.pnpm-store
USER node
WORKDIR ${WORKSPACE_DIR}
EXPOSE ${DSH_PORT}
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/dsh-entrypoint.sh"]
