# 部署 DSH Serve

把 dsh（DeepSeek Harness）的 web profile 部署到 K8S，做成多人可用的服务：数据在 NAS，会话在 PG，附件在对象存储，工作台前面有账号密码登录，业务流量经业务网关调 client-api。

别的项目拿到这个目录，填一份环境文件，就能部署出同样的一套。存储和入口以阿里云（NAS、OSS、ALB Ingress）为例，都已参数化；换别的云时改 `env` 里的 CSI 驱动、挂载参数、端点和 `ingress.yaml.tpl` 的 annotations。

```
浏览器 ──> Ingress ──> 登录代理（web-auth/）──> dsh 容器（0 号实例）
                        │ 没登录：登录页             ├─ 插件 proxy-auth：只认带信任头的请求（owner）
                        │ 登录后：转发并加信任头      ├─ 插件 client-api：/v1/*，Bearer key
                        └ /v1/：403                  ├─ 插件 session-postgres → PG
App / 网页 ──> 业务网关 ──> 用户路由组件（router/）──>  ├─ 插件 attachment-oss → 对象存储
                          （按用户选实例；单实例可不装） └─ 数据目录、插件目录、工作区 → NAS
```

部署图见 [docs/images/deployment.svg](../docs/images/deployment.svg)。

## 用法：填 env → 渲染 → apply

要的工具：`kubectl`、`docker`（构建机）、`envsubst`（gettext）、`jq`、`node`。

```bash
# 1. 填参数和密钥（两个文件都不进仓库，见 .gitignore）
cp deploy/env.example deploy/env                    # 参数；每一项都有注释
cp deploy/secrets.env.example deploy/secrets.env && chmod 600 deploy/secrets.env   # 密钥

# 2. 镜像：构建并推送（构建机要能访问基础镜像仓库和 npm 源，先 docker login）
deploy/build.sh

# 3. 渲染清单到 deploy/out/（缺参数、参数为空、还带尖括号占位都会报错，不产出文件）
deploy/render.sh

# 4. Secret 和 ConfigMap
deploy/secrets.sh all                               # 模型 key、接口 key、库口令、桶密钥、deploy key、部署补丁
deploy/web-auth/users.sh add <账号> [备注]           # 首个登录账号；同时建好登录代理的 Secret（含信任头的 key）
kubectl -n <命名空间> create configmap <登录代理名>-code --from-file=proxy.mjs=deploy/web-auth/proxy.mjs

# 5. 发布
kubectl apply -f deploy/out/nas.yaml
kubectl apply -f deploy/out/web-auth/k8s.yaml
kubectl apply -f deploy/out/k8s.yaml
kubectl apply -f deploy/out/ingress.yaml            # 再给域名加一条指向负载均衡的 DNS 记录

# 6. 装插件（见下文「插件」），登记初始版本
deploy/plugin-release.sh adopt

# 7. 检查（见 deploy/acceptance/README.md）
kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh -- node --input-type=module - < deploy/acceptance/selftest/upload-selftest.mjs

# 8. 用户路由组件（建议单实例时就装，以后加实例不用改网关）：镜像、清单、登记实例，见 router/README.md
```

所有脚本开头都 source 同一份环境文件（`lib/env.sh`）：默认 `deploy/env`，换别的用 `DSH_SERVE_ENV=<路径>`；密钥文件默认是环境文件同目录的 `secrets.env`，换别的用 `DSH_SERVE_SECRETS_ENV=<路径>`。一个仓库管多套环境时，每套一份环境文件。

**环境文件要让所有会发布的人拿到同一份**（放进各自项目的私有仓库或配置库）：清单是从它渲染出来的，别人用旧的环境文件发布，会把线上的修复覆盖掉，甚至悄悄关掉 PG / 对象存储（见检查清单第 5 条）。

事先要准备好的云资源（本目录不创建）：命名空间和镜像拉取 Secret；NAS 文件系统和挂载点（和集群网络互通）；PG 实例、库（默认名 `dsh_serve`）和账号（插件自己建表）；私有桶和只能读写这个桶的访问密钥；域名和证书；模型提供商的 key。

## 部署检查清单

dsh 按「装在自己电脑上」设计：目录归自己所有、主目录一直在。放进容器，这两个前提都要部署方补上。「图片上传失败」「重启后工作区消失」这类问题都是部署配置的问题，不是 dsh 的功能开关。改清单模板、换存储、升级 dsh 时逐条过：

1. **挂没挂**：数据目录（`DSH_HOME`）、用户主目录、工作目录都在 NAS 上；没列进 `volumeMounts` 的路径重启即清空。程序目录（`/opt/dsh`）不要挂，会盖住镜像里的新版本。
2. **归谁**：这几个目录的属主是运行用户（uid 1000）。subPath 目录默认属主是 root，`fsGroup` 只改属组，而且 NAS 卷根本不应用 `fsGroup`；属主只靠启动前步骤 `own-dsh-home`，新增挂载要同时加进它。属主不对时 dsh 存附件前的 `chmod 700` 报 `EPERM`，图片和文件全部上传失败，而且 **HTTP 仍是 200**（错误在返回内容里），要看 `$DSH_HOME/attachments/` 有没有新文件。
3. **重建前**：看用户主目录、`/tmp` 里有没有用户的文件，看最近有没有人在对话，并提前告知。
4. **重建后**：插件 0 失败还不够，再跑 `deploy/acceptance/selftest/upload-selftest.mjs`，并确认工作区目录还在。
5. **改完当天把环境文件和模板同步出去**：别人用旧的发布，会把线上的修复覆盖掉。尤其是 `DSH_SERVE_SESSION_PG_HOST`、`DSH_SERVE_ATTACHMENT_OSS_BUCKET` 这两个总开关和 `DSH_SERVE_RELEASE`。
6. **节点磁盘**：镜像约 1.2 GB（加回可选包约 1.6 GB）。换更大的镜像前先算节点磁盘余量，离驱逐阈值要有富余。

## 实例和 StatefulSet

- 一个 Pod 是一个实例，**实例名就是 Pod 名**（`<dsh 名>-0`、`<dsh 名>-1`…）：NAS 目录 `instances/<Pod 名>/`、会话写入权（`DSH_SERVE_INSTANCE`）、路由表里登记的名字都是它，重启、换节点都不变。
- 两个 Service：`<dsh 名>`（80，落到任意实例，单实例时给网关和自检用）和 Headless Service `<dsh 名>-headless`。后者给每个 Pod 固定域名 `<Pod 名>.<dsh 名>-headless.<命名空间>.svc.cluster.local:<dsh 端口>`，**要带容器端口**（Headless 不做端口转换）。路由组件和登录代理用它；登录代理固定连 0 号实例。
- 起不来时怎么退：重新 `apply` 旧清单即可，坏 Pod 会被自动换掉（`podManagementPolicy: Parallel`；默认的 `OrderedReady` 要先手工删坏 Pod）。
- **节点失联时不会自动在别处重建**：K8S 不能确定旧 Pod 已停，会一直等。确认节点真的停了，再 `kubectl -n <命名空间> delete pod <Pod 名> --force --grace-period=0`；节点其实还活着时这么做会有两个进程写同一个实例目录。
- 实例名为什么不能随便改、清单里哪几项不能去掉，见 [docs/DSH-Serve.md](../docs/DSH-Serve.md) 第五节「一个 Pod 一个实例」。

看现在的状态：

```bash
kubectl -n <命名空间> get sts,pod -l app=<dsh 名>
deploy/router/route.sh list                       # 每个实例的状态和人数
# 重启、发布前看有没有人正在等回答（在会话库里执行）
#   select writer_instance, count(*) from sessions where active_until > now() group by 1;
```

重启、换插件版本、换镜像都会让这个实例停一会儿：正在生成的回答会断，之后可以接着聊；其他用户在这期间得到 503。实测单实例约 20～30 秒。

### 加实例、减实例

**两个实例只在测试环境的集群上跑过，生产环境还没开过**，先做完 [docs/DSH-Serve.md](../docs/DSH-Serve.md) 第十七节「多容器」列的前置项。要求已经装了路由组件，业务网关指向它；网关还直连 dsh 的 Service 时不能加，请求会随机落到不同实例。

加一个：

1. 看节点放不放得下新 Pod 的 request；看 NAS 的 `instances/` 下、路由表和路由组件的固定地址表里有没有和新 Pod 重名的旧实例，有就先清掉（会话库里旧会话的 `writer_instance` 留着旧名字没关系，只要没有没到期的 `active_until`）。
2. 清单模板里的副本数加一，渲染、应用，等新 Pod 就绪。数据目录由启动前步骤自动建好；插件和模型配置在 `releases/` 里，各实例共用。**在工作台网页上填的 key 不共用**：它们在各实例自己的 `.credentials.yaml` 里，新实例上没有，加实例前先改成由 Secret 统一下发的环境变量。多实例后也不要再在网页上装插件：只有当前实例会当场加载。
3. 从路由组件的 Pod 里带 key 访问 `http://<新 Pod 名>.<dsh 名>-headless.<命名空间>.svc.cluster.local:<dsh 端口>/v1/parameters`，返回 200。
4. `route.sh add <新 Pod 名>`：从这时起新用户会分过去，老用户不动。
5. 环境文件的 `DSH_SERVE_WEB_AUTH_INSTANCES` 加上新 Pod 名，更新登录代理，监控页才能选到它；装了经营数据统计服务的，`usage/k8s.yaml.tpl` 的 `volumeMounts` 照着加一行，否则新实例上的提问没有耗时和 token。

减一个（只能减序号最大的）：`route.sh drain` → 逐个 `route.sh move` 走上面的用户 → 副本数减一 → `route.sh remove`。NAS 上的实例目录留着，不影响别的实例。

工作台固定连 0 号实例。会话在库里，各实例的会话都看得到；但工作区登记、日志、定时任务只有 0 号实例自己的。

### 从 Deployment 换成 StatefulSet

从以前的 Deployment 版清单换过来（以前实例名是环境文件里的 `DSH_SERVE_INSTANCE`，现在是 Pod 名）。要停一次服务；旧的 Deployment 留到稳定后再删，**删掉它之前不要加第二个副本**（以前的实例名如果是 `<dsh 名>-1`，正好和第二个 Pod 重名）。这套步骤在一个项目上做过演练和正式切换，服务中断约 20～40 秒。

停机前：

1. 先建好新名字的 Secret、ConfigMap 和两个 Service，内容和旧的一致；新 Service 这时还没有 Pod，不影响现有流量。
2. 路由组件的地址：旧实例名写进固定地址表、指向旧 Service，新实例名走地址模板；应用后它会滚动重启。没装路由组件的跳过。
3. 用服务端试运行（`kubectl apply --dry-run=server -o yaml`）展开新清单，和线上 Deployment 的 Pod 模板逐项比：除了名字，不应该有别的差别。**插件版本尤其要一致**，否则切换时会顺带换掉插件。
4. 确认没有人正在等回答，通知同事这段时间不要发布。

停机：

5. 旧 Deployment 缩到 0，**等 Pod 消失**。
6. 会话库里执行 `update sessions set active_until = null where writer_instance = '<旧实例名>'`：正在回答时被停掉的会话还占着写入权，改名后不再是「同名重启」，不清的话要等到期（最长 300 秒）才能续聊。
7. NAS 上把 `instances/<旧实例名>` 改名成 `instances/<dsh 名>-0`。
8. `apply` 新清单，把旧 Service 的 selector 改成指向新 Pod（当别名用，登录代理、网关这时都不用改），等就绪。

恢复之后：

9. `route.sh rename <旧实例名> <dsh 名>-0`；确认旧会话能续聊、新会话记在新实例名下、`instances/` 下没有又冒出旧名字的目录。
10. 登录代理重新渲染后 `apply`（改连 0 号实例），Ingress 换新名字。环境文件里的 `DSH_SERVE_INSTANCE` 已经没用，删掉。
11. 稳定几天后，删旧的 Deployment、Service、Secret、ConfigMap，去掉路由组件固定地址表里的旧名字。

**回退**（第 11 步之前都可以）：停 StatefulSet 并等 Pod 消失 → 清空新实例名没到期的占用 → 目录改回旧名 → 旧 Service 的 selector 改回 → 旧 Deployment 扩回 1 → `route.sh rename` 改回旧名。登录代理已经改过的，要应用回旧的清单。

**最好写成脚本**：第 5～8 步连着跑，新 Pod 没按时就绪就自动走回退；先在测试环境把切换、回退、再切换各跑一遍。

## 每个文件做什么

| 文件 | 作用 |
| --- | --- |
| `env.example`、`secrets.env.example` | 全部参数和密钥的清单，带注释，不含真实值 |
| `lib/env.sh` | 脚本共用的环境加载：source 环境文件和密钥文件，`need` 检查必填项，`K` 是带命名空间的 kubectl |
| `render.sh` | 用 envsubst 把 `*.yaml.tpl` 渲染到 `out/`；缺变量报错，不渲染出空值 |
| `Dockerfile` | 两阶段：完整版 Node 镜像里 `npm install -g @deepseek-ai/dsh@<版本>` 并删掉可选包，拷到 slim 镜像，以 `node` 用户运行；带 git、openssh-client（插件管理器要用）和 pnpm（装 / 卸插件调它，缺了报 `spawn pnpm ENOENT`） |
| `entrypoint.sh` | `dsh web` 绑 `POD_IP`（dsh 不接受 `0.0.0.0`）；另起一个 `127.0.0.1` 回环转发，让 `kubectl port-forward` 能用；叠加 `/etc/dsh/*.patch.yml`；`DSH_TRUSTED_HOSTS` 转成 `--trusted-host` |
| `build.sh` | `docker build` + `docker push`，可选 `--deploy` 重启 |
| `deploy.patch.yml` | 部署方补丁（锁定的配置）：默认模型（示例，要自己填）、关掉外发插件、Git 超时、Cookie 有效期 |
| `k8s.yaml.tpl` | dsh 的 Service + Headless Service + StatefulSet（Pod 名 = 实例名，`<dsh 名>-0` 起） |
| `nas.yaml.tpl` | NAS 的静态 PV + PVC |
| `ingress.yaml.tpl` | 公网入口，后端是登录代理；回滚 `kubectl delete -f deploy/out/ingress.yaml` |
| `secrets.sh` | 建 / 更新 dsh 容器用的 Secret 和补丁 ConfigMap |
| `usage/` | 经营数据统计服务的镜像、清单模板，见 [usage/README.md](usage/README.md)（未验证） |
| `router/` | 用户路由组件的镜像、清单模板和路由表管理脚本 `route.sh`，见 [router/README.md](router/README.md)（渲染出的清单未验证） |
| `plugin-release.sh` | 插件目录按版本管理：建新版本、切换、回退 |
| `restart-dsh` | 研发在工作台终端里自己重启 dsh 的脚本，装在 NAS 的 `$DSH_HOME/bin/` |
| `login-url.sh` | 打印 dsh 启动 token 登录链接（有登录代理时只作应急） |
| `projcache-repair.mjs` | 找回「聊过、但从工作台会话列表里消失了」的会话，见下文「会话从工作台列表里消失了」 |
| `nas-migrate.sh`、`nas-sync.mjs` | 从旧数据卷搬到 NAS（只在迁移已有部署时用） |
| `compose/` | 不用 K8S 的单主机部署：compose 文件、离线包的打包脚本 `pack.sh` 和安装脚本 `install.sh`，见 [compose/README.md](compose/README.md) |
| `web-auth/` | 账号密码登录代理：`proxy.mjs`、`k8s.yaml.tpl`、账号脚本 `users.sh`，见 [`web-auth/README.md`](web-auth/README.md) |

## 镜像

- 版本、pnpm 版本、基础镜像、npm 源都在环境文件里。**pnpm 版本要跟 dsh 上游 `package.json` 的 `packageManager` 一致**，升级 dsh 时一起核对。
- 镜像默认删掉两个可选平台包（`DSH_SERVE_DSH_PRUNE`），缺了只是对应功能不可用：LibreOffice 套件（约 244 MB，网页端预览 Word / Excel / PPT）、sherpa-onnx（约 32 MB，本地语音识别 / 合成）。要加回来就把它们从 `DSH_SERVE_DSH_PRUNE` 里去掉（全部保留写成空串）。
- 清单里 `imagePullPolicy: Always`：tag 不变时，推了新镜像，**任何一次重启都会把它带上线**（包括研发自己跑 `restart-dsh`）。
- dsh 只在**安装**插件时检查插件的 `engines.dsh`，已装的插件照常加载，所以升级时可以先换镜像、再更新插件。升级前备份：除 `.pnpm-store` 外的整个数据目录打包一份。
- 原项目有一条「境外构建机 → 对象存储中转 → 集群同地域的中转机 → 镜像仓库」的发布链路，是当时的网络条件决定的，没有搬过来。构建机直推镜像仓库太慢时自己加中转。

## 模型

| 项 | 位置 |
| --- | --- |
| 默认模型、关外发插件（锁定，网页改不了） | `deploy.patch.yml` → ConfigMap `<dsh 名>-patch` → 挂到 `/etc/dsh/`，入口脚本 `--patch` 叠加 |
| 模型 key | 密钥文件的 `DSH_SERVE_LLM_API_KEY` → Secret `<dsh 名>-llm` → 容器环境变量（名字是 `DSH_SERVE_LLM_KEY_ENV`，提供商配置里用 `apiKeyEnv` 引用，不进任何配置文件） |
| 模型提供商 | NAS 上的 `$DSH_HOME/profiles/web/cordis.patch.yml`，网页「设置 → 模型」直接改，保存即生效，重启不丢 |

- **提供商不要写进 `deploy.patch.yml`**：启动参数 `--patch` 优先级高于网页设置，写进去网页上就改不了，保存时报 `Configuration for "…" is overridden by a home patch or command-line overlay`。
- **默认模型要锁**（`deploy.patch.yml` 里的示例，填好再去掉注释）：dsh 自带的默认模型是 DeepSeek 官方接口，没有它的 key 就不可用；不锁的话，任何人在会话里切换模型都会改掉所有人的默认值。
- **新加的模型能看图就要勾「输入类型 → 图片」**：dsh 不会自己探测，没勾就拒收带图消息。只给实测能看图的模型勾，勾错了图片会存进会话、之后每轮都报错。
- 提供商也可以直接写进 NAS 上那个文件的 `llm-pi-ai` → `config.providers` 下再重启。OpenAI 兼容接口的示例（名字、地址、模型换成自己的）：

  ```yaml
  my-provider:
    displayName: 我的模型提供商
    apiKeyEnv: LLM_API_KEY               # 和环境文件的 DSH_SERVE_LLM_KEY_ENV 一致
    api: openai-completions
    baseURL: https://llm.example.com/v1
    # compat: {thinkingFormat: deepseek}  # 思考内容放在 reasoning_content 字段的提供商要加
    models:
      - id: my-model
        name: 我的模型
        input: [text, image]             # 实测能看图才写 image
  ```

```bash
# 改了 deploy.patch.yml：先在 Pod 里 dsh --profile web --patch <文件> --dump-config 验证，再：
deploy/secrets.sh patch && kubectl -n <命名空间> rollout restart sts/<dsh 名>
# 换了模型 key（先改密钥文件）：
deploy/secrets.sh llm && kubectl -n <命名空间> rollout restart sts/<dsh 名>
```

- `--patch` 必须写在 `--host` 等 web 专用参数**之前**，否则报 `unknown option '--patch'`、容器起不来（`entrypoint.sh` 已经按这个顺序写，改它时注意）。
- 容器里没有 dsh 的系统沙箱后端，shell 工具默认拒绝执行命令；文件查看等工具正常。
- 命令行自测用临时 `DSH_HOME`，不碰网页实例的数据：`kubectl exec` 进 Pod 跑 `DSH_HOME=/tmp/h dsh --patch /etc/dsh/deploy.patch.yml --patch <带提供商的补丁> --profile headless "1+1 等于几"`。headless 是一次性运行器，不组合 preset。

## 持久化（NAS）

NAS 上的目录（`<子目录>` 是 `DSH_SERVE_NAS_SUBDIR`）：

| NAS 路径 | 容器里 | 说明 |
| --- | --- | --- |
| `<子目录>/instances/<实例>/` | `DSH_HOME` | 凭据、网页端配置、日志、附件缓存、投影缓存；只有这一个实例写 |
| `<子目录>/releases/<版本>/web`、`local-plugins` | `$DSH_HOME/profiles/web`、`$DSH_HOME/local-plugins` | 插件目录，按版本存放 |
| `<子目录>/shared/workspace` | 工作目录 | 进程工作目录；经 client-api 来的会话，每个用户的工作区在它下面 |
| `<子目录>/shared/home` | 用户主目录 | |

- 其他路径都在容器磁盘上，重启即清空。
- **NAS 断网时整个服务没有响应**，恢复后自动继续（`deploy/acceptance/nas-e2e/cut.sh` 可以复现）。
- 每个实例只写自己的 `instances/<实例>/`：StatefulSet 保证同名 Pod 不会同时有两个。NAS 用了 `nolock`，文件锁只在本节点有效，不要让两个 Pod 写同一个文件。
- 投影缓存放在实例目录里而不是临时盘：放临时盘的话 Pod 一重建，工作台旧会话的标题和统计全丢。
- 首次部署不用手工建目录：`own-dsh-home` 会建好版本目录并改属主。它以 root 身份在 NAS 上 `chown`，要求 NAS 没有开 root squash。
- 删除 PVC 不会删数据（PV 是 Retain）。
- 用块存储卷（一块盘只能挂给同一可用区的一个节点上的一个 Pod）代替 NAS 也能跑，但换节点受可用区限制，也做不了以后的多实例；本目录的清单和 `plugin-release.sh` 都按 NAS 写。

### 从旧数据卷搬到 NAS

`nas-migrate.sh` 是通用化之后的搬迁脚本：只在「已有一套用别的清单部署、数据在一个 PVC 上的 dsh」要换到本目录的 NAS 布局时用，全新部署不需要。用法见脚本开头。它要求旧卷里数据目录、工作目录、用户主目录各是一个子目录（子路径填在环境文件的 `DSH_SERVE_OLD_SUBPATH_*`）。旧卷全程只读；切换失败会按停机前导出的 Deployment 拉起旧卷版。**通用化之后没有在真实集群上跑过**，第一次用先在测试环境走一遍。

## 会话存 PG

插件 `session-postgres`（会话）和 `client-api`（会话索引、附件归属）用同一个库。

- 开关是 `DSH_SERVE_SESSION_PG_HOST`：清单里去掉它并重启，就退回文件存储，而切换之后的新会话和新消息不会回到文件。所以**不要用缺这一段的旧清单发布**。
- 口令在 Secret `<dsh 名>-session-pg`；库账号换密码时 `deploy/secrets.sh session-pg` 再重启。变量名里的 `PASSWORD` 不能改：dsh 靠这个字样在起 shell 等子进程时滤掉它。
- 在库里删会话不要直接删行：运行中的 dsh 察觉不到，要重启才消失。用标记删除并更新 `rev`。
- 已有文件会话要搬进 PG：临时加环境变量 `DSH_SERVE_SESSION_PG_IMPORT=1` 启动一次（只读旧文件，可重复），搬完去掉。
- 排错看 NAS 上的运维日志 `$DSH_HOME/logs/ops-<日期>.jsonl`（插件 ops-log）：插件日志（含导入结果、连不上库的告警）只写在这里，`kubectl logs` 里没有。
- 新部署好之后先跑 `deploy/acceptance/selftest/pg-selftest.sh --k8s <命名空间> <dsh 名> --restart`，说明见 [acceptance/README.md](acceptance/README.md)「会话库自测」。
- 改了相关配置或升级之后跑 `node deploy/acceptance/selftest/session-pg-selftest.mjs --restart`（会重启一次 dsh 容器）。

## 附件存对象存储

插件 `attachment-oss`：附件以私有桶为准，NAS 上的 `$DSH_HOME/attachments` 只做缓存。

- 开关是 `DSH_SERVE_ATTACHMENT_OSS_BUCKET`：去掉并重启即退回只存 NAS，所以同样**不要用旧清单发布**。`_REGION`、`_ENDPOINT`、`_PUBLIC_ENDPOINT` 都必填：服务端走 `_ENDPOINT`（尽量内网），给浏览器的签名地址用 `_PUBLIC_ENDPOINT`。
- 密钥在 Secret `<dsh 名>-attachment-oss`。**只给这一个桶的读写权限**：能用 dsh 终端的人可以从 `/proc/<pid>/environ` 读到容器环境变量（dsh 只在起子进程时滤掉它们），库口令、桶密钥、接口 key 都在其中。账号开给更多人之前重新评估。
- 已有本地附件要搬进桶：临时加 `DSH_SERVE_ATTACHMENT_OSS_IMPORT=1` 启动一次，搬完去掉。
- 自测：`deploy/acceptance/selftest/attachment-oss-selftest.mjs`。

## 插件

dsh 从 Git 仓库按「提交号 + 子目录」装插件。把本仓库（或你的 fork）的地址填进 `DSH_SERVE_PLUGIN_REPO`；私有仓库用**只读 deploy key** 经 SSH 读：

```bash
ssh-keygen -t ed25519 -N '' -f <私钥文件>                 # 公钥加到仓库的 Deploy keys，不开写权限
ssh-keyscan <Git 主机> > <known_hosts 文件>               # 拿到后和 Git 主机公布的指纹核对
deploy/secrets.sh git                                    # 建 Secret，挂到 /etc/dsh-git/；换 key 后重跑，不用重启
kubectl -n <命名空间> exec sts/<dsh 名> -c dsh -- git ls-remote <仓库的 ssh 地址>   # 自检
```

- 环境变量 `GIT_SSH_COMMAND` 指定只用这把 key、只信挂进来的主机公钥。这个变量名不含 KEY / TOKEN 等字样，dsh 起 pnpm / git 子进程时不会滤掉；带这些字样的环境变量会被 dsh 去掉。
- 私钥对能登录工作台的人可见（网页终端能读 `/etc/dsh-git`），所以只给只读、只给这一个仓库；成员变动或疑似泄露就换 key。

首次安装（按仓库根 `package.json` 的 `dshServe.installOrder` 顺序，`<提交号>` 为完整 40 位）：

```bash
kubectl -n <命名空间> exec sts/<dsh 名> -c dsh -- sh -c \
  'cd /tmp && dsh plugin --profile web add "<DSH_SERVE_PLUGIN_REPO>#<提交号>&path:/plugins/<目录>"'
kubectl -n <命名空间> rollout restart sts/<dsh 名>   # 命令行装的，重启一次确保加载完整
deploy/plugin-release.sh adopt                               # 把这个初始版本登记为「已完成」
```

业务入口插件装好后，把 client-api 新会话挂的入口 preset（环境文件的 `DSH_SERVE_AGENT_PRESET`，插件没有默认值）写进 NAS 上的 `$DSH_HOME/profiles/web/cordis.patch.yml`，再重启；或者在工作台「平台页面 → 客户端接入配置」里选（client-api 0.15.0 起，不用重启）。工作台「设置」里的默认预设只管工作台自己的会话，改它不起作用。留空时新会话不挂 preset，用 profile 的默认 agent。

要点：

- **`dsh plugin add` 新包、`remove` 会在运行中的 dsh 里立刻热加载、热卸载；已装的包换版本不会热加载**，要重启才生效。装包本身就是上线：新版本依赖新的环境变量、数据目录或凭据时，先把这些备好再装。
- 由入口 preset 加载的业务模块，dsh 的热更新管不到（日志原因是 `unmanaged-plugin`），不重启会新旧代码混用。网页更新插件后**提示「请重启 DSH」就要重启一次**，卸载重装、反复开关都没用。
- dsh 不会自动更新插件。能在网页上更新的只有两种：从 npm 源装的，和 git 地址带完整 40 位提交号的。
- 同一路径的 `file:` 依赖（本地插件）pnpm 不会重新拷贝，**重启也不刷新**，要卸载重装（`plugin-release.sh new --local` 会这样做）。
- 装 Git 插件前 dsh 先用 `git ls-remote` 测连通；集群到 Git 主机时快时慢，所以 `deploy.patch.yml` 把超时放到了 60 秒。失败原因看 NAS 上 `profiles/web/.plugin-manager/logs/*/`。
- 网页「插件 → 添加插件」里的镜像源是 **npm 源**：用 Git 地址装时，插件本身仍从 Git 拉，镜像源只管它依赖的 npm 包。

### 环境不能联网：插件离线包

环境访问不了 Git 仓库和 npm 源时，上面的 `dsh plugin add` 和网页上的安装都用不了。用插件 `plugin-pack`：在一个能联网、已经把插件装好的环境打开 `/plugin-pack/` 点「生成离线包」，把下载的文件搬到目标环境，在它的 `/plugin-pack/` 页面上传、核对、安装；有问题可以退回上一份。两边的 dsh 版本要完全一致。整体做法见 [docs/DSH-Serve.md](../docs/DSH-Serve.md) 第五节「插件怎么进到一个环境」，细节见 [plugins/plugin-pack](../plugins/plugin-pack/README.md)。

多个实例共用一个版本目录时不要用它的安装功能（配置 `install: false`），换插件用下面的版本目录切换。

### 按版本发布和回退

正式发布不要直接在线上装：`plugin-release.sh new` 在临时 Pod 里从当前版本复制出一个新版本目录、装好插件、检查配置能展开、插件齐全、能启动，全程不影响线上；`switch <版本> --yes` 改写环境文件的 `DSH_SERVE_RELEASE`、重新渲染并发布（会重启 dsh）。回退就是 `switch` 回旧版本。

```bash
deploy/plugin-release.sh new --add "<DSH_SERVE_PLUGIN_REPO>#<提交号>&path:/plugins/client-api"
deploy/plugin-release.sh switch <新版本>          # 先看差异
deploy/plugin-release.sh switch <新版本> --yes    # 切换；之后把改过的环境文件同步给其他人
```

要在测试环境里试这个脚本，另写一份环境文件（dsh 名、NAS 子目录指向测试用的），用 `DSH_SERVE_ENV` 指过去。

### 研发自己重启 dsh

```bash
# 安装 / 更新脚本（放在 NAS 上，重建 Pod 不丢）
kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh -- sh -c \
  'mkdir -p "$DSH_HOME/bin" && cat > "$DSH_HOME/bin/restart-dsh.tmp" && chmod 755 "$DSH_HOME/bin/restart-dsh.tmp" && mv "$DSH_HOME/bin/restart-dsh.tmp" "$DSH_HOME/bin/restart-dsh"' < deploy/restart-dsh
```

研发在工作台的终端里运行 `$DSH_HOME/bin/restart-dsh`（`--check` 只检查不重启），看完检查结果输入 `yes`，然后刷新页面、新建会话验证。多个插件全部更新完再重启一次。

- 只重启 Pod 里的 dsh 容器，Pod 名称和 IP 不变，`RESTARTS` 加 1；不需要 K8S 权限。10 分钟内连续重启，K8S 会逐次延长等待。
- 记录在 `$DSH_HOME/logs/restart.jsonl`，记不到账号。能登录工作台的人都能重启，账号不要开给终端用户或试用人员。
- 「最近有没有人提问」靠运维日志插件 ops-log 的日志判断，没装它就查不到。

## 会话从工作台列表里消失了

**现象**：聊过的会话，dsh 重启以后在工作台左侧的会话列表里看不到了；经接入层的客户端列表和历史照常。

**先分清是哪一种**：

1. 会话还在不在：会话存 PostgreSQL 时查 `sessions` 表有没有这个会话号、`session_events` 里有没有它的事件。不在了是另一回事（被删了），这个脚本帮不上。
2. 在的话看它的投影缓存 `$DSH_HOME/storages/session_projcache/sessions/<会话号>.json`：里面 `sessionListMetadata` 停在 `"seq":-1`、`"blank":true`，就是这里说的情况。
3. 运维日志里应该有成批的 `session projection cache: … failed (cache stays stale)`（`ops-log` 0.2.0 起会在「平台问题」里报出来）。

**原因**：dsh 把一个会话的全部投影状态打成一份存盘，写失败时缓存停在建会话那一刻；重启后工作台按缓存列会话，把它们当成空白会话藏起来。最常见的写失败原因是某个插件的投影状态里有值为 `undefined` 的字段。

**处理顺序**：

1. **先把写失败的原因修掉**，否则修完还会再坏：装上 `ops-log` 0.3.0 起的会话投影守卫，或修掉写坏投影的插件。修掉以后新会话不再出问题，**但旧会话不会自己回来**（dsh 的缓存不回头读会话日志重算）。
2. 只统计：`<进容器> env MODE=dry node --input-type=module - < deploy/projcache-repair.mjs`。看 `repaired`（会修几个）、`blank`（真的没聊过，不动）、`noLog`（会话存储里已经没有，不动）。
3. 真改：把 `MODE=dry` 换成 `MODE=apply`。可以先用 `ONLY=<会话号>` 只改一个看看。改之前的文件自动备份，输出最后一行写明备份在哪、怎么回退。
4. **重启 dsh**（缓存启动时整份读进内存，不重启看不到）。
5. 校验：`MODE=verify`，加 `WORKSPACE=users/<用户>` 列出某个用户的会话。再在浏览器里看一眼。

`<进容器>`：K8S 上是 `kubectl -n <命名空间> exec -i sts/<dsh 名> -c dsh --`，单主机部署是 `docker exec -i <容器名>`。脚本从标准输入送进去，用容器自己的环境变量连会话库，不用拷文件、不用另配口令。

**它做什么、不做什么**：只改缓存文件里「是否空白、最近提问时间、标题」三栏，按会话日志算；其余栏不动，会话下次被加载时 dsh 自己从各栏的位置接着折叠，之后整份重写。不碰会话存储。只认缓存格式第 7 版（dsh 0.4.0-rc.1），别的版本一个都不动。

**别的办法为什么不用**：在工作台里点开会话没用（用户会话在工作台只读，不加载）；删掉缓存文件再重启能让会话出现，但没有标题，之后也补不回来。

**验证程度**：题目 `tests/e2e/projcache-repair.mjs`（15 项，文件后端，进 CI）。连 PostgreSQL 的路径没有自动化题目，在一个 K8S 部署和一个单主机部署上各实际用过一次（共找回八百多个会话）。**升级 dsh 后先重跑这套题**，过了才能在新版本上用。

## 访问

日常用账号密码登录（`web-auth/`）。账号、Cookie、排障见 [`web-auth/README.md`](web-auth/README.md)。

dsh 自己的启动 token 登录仍在，只作应急（代理坏了、要绕开代理时）：

```bash
kubectl -n <命名空间> port-forward pod/<dsh 名>-0 <dsh 端口>
deploy/login-url.sh --local       # 打开它给出的 http://localhost:<dsh 端口>/?token=<值>
```

本地端口必须和 dsh 端口相同：`/api` 只信任 `DSH_TRUSTED_HOSTS` 里列的 authority。token 每次 Pod 启动都换；换到的 dsh Cookie 有效期是 `deploy.patch.yml` 的 `cookieMaxAgeDays`。

自测 WebSocket 时 curl 要加 `--http1.1`：经 HTTPS 负载均衡默认协商成 HTTP/2，`Upgrade` 握手会失败；浏览器走 HTTP/1.1，不受影响。

## 业务网关要满足什么

业务网关（鉴权、限流、业务协议）各项目不同，不在本仓库里。它在集群内经用户路由组件的 Service 调 client-api 的 `/v1/*`（没装路由组件、只有一个实例时，直接用 dsh 的 Service `http://<dsh 名>.<命名空间>.svc.cluster.local`），公网的 `/v1/` 被登录代理挡掉。网关要做到四件事：

1. **带 Bearer key**：每个请求加 `Authorization: Bearer <DSH_SERVE_CLIENT_API_KEY>`。`/v1/*` 只靠这个 key；集群内谁都能连 Service，所以 key 只放在网关和 dsh 容器里（要更强的隔离就开 NetworkPolicy）。
2. **注入 user**：用网关自己鉴权得到的用户标识覆盖请求里的 `user`（JSON 体或查询参数），不能信客户端传来的值。client-api 按它隔离会话、工作区和附件。
3. **上传带 `X-User-Id`**：`POST /v1/files/upload`（multipart）的用户只认这个请求头，表单里的 `user` 会被忽略。其他接口带了这个头时，必须和注入的 `user` 相同，否则返回 `400 user_mismatch`；经用户路由组件时每个请求都要带。
4. **SSE 字节级透传**：流式回答不缓冲、不改写、不重新分帧（关掉响应缓冲和压缩，读到多少转多少），超时按长连接放宽；负载均衡的空闲超时也要够长。

换接口 key：改密钥文件 → `deploy/secrets.sh client-api` → 网关和 dsh 容器都重启。自检（集群内，带 key 200、不带 401）：从网关 Pod 里 `curl -H "Authorization: Bearer <key>" http://<dsh 名>.<命名空间>.svc.cluster.local/v1/parameters`。

## 安全与限制

dsh 上游的 `SAFETY.md` 写明它未经安全审计，会执行模型生成的命令。

- 公网先过账号密码登录代理，**默认没有来源 IP 限制**（`ingress.yaml.tpl` 里有按来源 IP 放行的模板）；账号、登录 Cookie 都等于操作权限（含 shell），不要贴到群里，成员离开当天删账号。
- 所有登录账号都是 dsh owner：看得到全部会话、能用 shell、能读到容器环境变量里的密钥。工作台只开给研发和运维，终端用户走业务网关 → client-api。
- 经 client-api 进来的会话能用哪些工具，由入口 preset 决定；面客的 preset 不要带 shell / 读写文件的工具（`deploy/acceptance/regression` 的行为题可以检查）。
- 不挂 ServiceAccount token；非 root、去掉全部 capabilities（只有改属主的启动前步骤带 `CHOWN`）。
- 模型密钥不放进镜像，用 K8S Secret 注入。Pod 网络能访问内网资源：没确认过不要往容器里配业务库口令。
- 防伪造登录身份靠信任头的值保密；要在网络层隔离还得开 NetworkPolicy（有的集群网络插件默认关着，开启是集群级改动）。
