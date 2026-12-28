# 单主机部署（docker compose）

一台 x86_64 的 Linux 服务器上起全套：`dsh`（工作台和 client-api）、`web-auth`（账号密码登录）、`postgres`（会话）。和 K8S 形态用同一个镜像、同一套插件、同一套目录约定，区别只是共享存储、PG、入口换成了本机的目录和容器。按**离线包**交付：目标主机不需要联网，也不需要另装 compose、node、git。

| 文件 | 作用 |
| --- | --- |
| `pack.sh` | 在能联网的构建机上出离线包：构建镜像、把插件预装进版本目录、导出镜像、带上 compose 可执行文件、写版本清单和校验值，打成一个 tar |
| `install.sh` | 随包交付，在目标主机上跑：装前检查、安装、升级、回退、登录账号、自测、启停 |
| `docker-compose.yml` | 三个常驻容器加一个启动前改属主的一次性容器；挂载和 K8S 清单一一对应 |
| `env.example` | 参数说明。`install.sh` 首次安装时自动生成 `<安装目录>/env`，一般不用手写 |
| `BUNDLE-README.md` | 放进包里的说明（给装的人看） |

```bash
# 构建机
deploy/compose/pack.sh --out <目录> --pnpm <pnpm 版本>      # pnpm 版本和 dsh 上游的 packageManager 一致
# 目标主机：把 tar 和 .sha256 送过去
sha256sum -c dsh-serve-single-host-<版本>.tar.sha256 && tar -xf dsh-serve-single-host-<版本>.tar && cd dsh-serve-single-host-<版本>
sudo ./install.sh check && sudo ./install.sh install --public-url https://dsh.example.com/
sudo /opt/dsh-serve/install.sh user add <账号>
```

## 和 K8S 形态的对应

| K8S | 单主机 |
| --- | --- |
| StatefulSet，Pod 名 = 实例名 | 一个容器，实例名固定 `dsh-0`（容器的主机名也是它） |
| NAS 的 `instances/`、`releases/`、`shared/` | `<安装目录>/data/` 下同名子目录，以后迁到 K8S 可以直接拷 |
| 外部 PostgreSQL | `postgres` 容器，数据在 `data/pg`；改用外部库见下 |
| 对象存储 | 不用：附件存在 `data/instances/dsh-0/attachments` |
| Secret | `<安装目录>/secrets.env`（权限 600），只用来替换 compose 文件里的变量，不整份注入容器 |
| `users.sh` 写 Secret | `install.sh user …` 写 `secrets/users.json`，登录代理 15 秒内自动重读 |
| `plugin-release.sh` 在线装插件、切版本目录 | 插件在出包时预装；`install.sh upgrade` 换版本目录，`rollback` 换回去；平时换插件用插件离线包（工作台的 `/plugin-pack/` 页面） |
| 用户路由组件 | 不装（只有一个实例），业务网关直连 client-api 的端口 |

## 要知道的

- **升级会换掉整个插件版本目录**。模型提供商和各插件的配置（`cordis.patch.yml`）会带到新目录；**在工作台网页上装的插件不会带过去**，`upgrade` 发现这种插件会停下并列出来，`--force` 才继续。要长期保留的业务插件，出包时用 `pack.sh --extra-plugin` 预装进去；或者升级完把插件离线包再上传安装一次。
- **主机不能联网时，在工作台网页上装不了插件**（插件管理器每装一个都要联网核对全部依赖）。用包里预装的 `plugin-pack`：在能联网的环境把插件装好，打开那边的 `/plugin-pack/` 点「生成离线包」，再到这台主机的同一个页面上传、安装。两边的 dsh 版本要完全一致。说明见 [plugins/plugin-pack](../../plugins/plugin-pack/README.md)。
- **浏览器地址栏里的主机名必须在可信名单里**（`DSH_SERVE_PUBLIC_HOST`，另加的写 `DSH_SERVE_EXTRA_TRUSTED_HOSTS`），否则登录后页面是 403。
- **入口只有 HTTP 时登录不了**：登录 Cookie 默认带 `Secure`，浏览器经 HTTP 不会发它，表现是登录后又回到登录页。`env` 里把 `DSH_SERVE_WEB_AUTH_COOKIE_SECURE` 改成 `0` 再 `install.sh up`；有了 HTTPS 改回 `1`。
- **`/tmp` 的 tmpfs 要带 `exec`**：dsh 的原生模块加载器把 `.node` 文件放到 `/tmp` 再加载，docker 的 tmpfs 默认 `noexec`，不带的话 dsh 起不来（报 `No usable native binding found`）。compose 文件里已经带上，改它时别去掉。
- **client-api 的端口默认只绑本机**（`127.0.0.1:3080`）。业务网关在别的机器上时改 `DSH_SERVE_API_BIND`，并用主机防火墙只放行网关；它只靠一个 Bearer key 鉴权。
- **改用外部 PostgreSQL**：停 dsh → 从容器里 `pg_dump` → 在外部库导入 → `env` 里 `COMPOSE_PROFILES` 置空、`DSH_SERVE_SESSION_PG_HOST` 等改成外部库的 → 口令写进 `secrets.env` → `install.sh up`。→ 跑 `app/selftest/pg-selftest.sh --restart` → `docker stop` 停掉 PG 容器。PG 容器的大版本尽量和外部库相同。库账号用只管这个库的专用账号，不要用超级用户。这条路径实测过一次（PostgreSQL 18，数据量很小）。
- 没有高可用：主机或 dsh 重启期间服务中断。容量见 [docs/DSH-Serve.md](../../docs/DSH-Serve.md) 第十四节：2 核 3 GiB 的实例约 50 路同时回答。
- 入口的 HTTPS、80 / 443 不在这里：前面自己放反向代理转到登录代理，要支持 WebSocket、不缓冲、长连接不超时。

## 验证程度

在一台构建机上做过（dsh 0.4.0-rc.1，Docker 29，compose 5.8）：出包（约 384 MB）→ 删掉本机镜像 → 从包安装 → 容器网络设成不出主机后**清空实例目录重新首次启动** → 自测 9 项全过；登录代理的登录、错密码、可信主机名；用假模型提问、重启后续聊（会话从 PG 恢复）、别的用户看不到这个会话；升级、回退、升级后续聊；升级时发现网页上装的插件会停下。

**没有验证的**：别的 Docker 和 compose 版本、真正出站封闭的主机、只有 2 核 4 GiB 的主机、带业务插件的包、和别的服务共用 80 端口的反向代理。
