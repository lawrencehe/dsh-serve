# DSH Serve 单主机离线包

一台 x86_64 的 Linux 服务器，装了 Docker，就能装：不需要联网，不需要另装 compose、node、git。

## 装

```bash
tar -xf dsh-serve-single-host-<版本>.tar && cd dsh-serve-single-host-<版本>
sudo ./install.sh check                                   # 装前检查，不改任何东西
sudo ./install.sh install --public-url https://dsh.example.com/    # 约 2 分钟，装完自动自测
sudo /opt/dsh-serve/install.sh user add <账号>             # 建工作台登录账号，打印密码
```

`./install.sh` 不带参数看全部命令和选项（安装目录、监听地址、时区）。

## 装完有什么

| | |
| --- | --- |
| 三个常驻容器 | `dsh`（工作台和 client-api）、`web-auth`（账号密码登录）、`postgres`（会话） |
| 安装目录（默认 `/opt/dsh-serve`） | `env` 参数、`secrets.env` 密钥、`users.csv` 账号表、`data/` 全部数据、`install.sh` |
| 工作台 | `--public-url` 给的地址，经登录代理（默认监听 8080） |
| client-api | 默认 `127.0.0.1:3080`，`/v1/*`，Bearer key 在 `secrets.env`；给业务网关用，登录代理不转发它 |

## 装完要做的

1. **配模型**：登录工作台「设置 → 模型」加提供商（OpenAI 兼容接口），`apiKeyEnv` 填 `LLM_API_KEY`；key 写进 `secrets.env` 的 `DSH_SERVE_LLM_API_KEY`，然后 `install.sh up`。主机要能访问模型接口。
2. **装业务插件**：主机能访问插件所在的 Git 仓库和 npm 源时，在工作台「插件」里装。**主机不能联网时**用插件离线包：在一个能联网、dsh 版本相同、已经把插件装好的环境打开 `/plugin-pack/` 点「生成离线包」，把文件搬过来，在这台主机的 `/plugin-pack/` 页面上传、核对、安装（dsh 会重启一次），有问题可以退回上一份。升级本包以后要把离线包再上传安装一次。
3. **测会话库**：配好模型后跑 `sudo /opt/dsh-serve/app/selftest/pg-selftest.sh --restart`（会重启一次 dsh，调模型约 8 问），确认会话真的写进 PG、重启后能从 PG 恢复。换成外部 PostgreSQL 之后也要跑。
4. **入口**：要 HTTPS 或 80 / 443 端口时，前面放一个反向代理转到登录代理；要支持 WebSocket、不缓冲、长连接不超时。
5. **备份**：整个安装目录。库在 `data/pg`，也可以进 `postgres` 容器 `pg_dump`。

## 升级和回退

拿到新包后解开，在新包目录里 `sudo ./install.sh upgrade`（重启约半分钟）；有问题 `sudo /opt/dsh-serve/install.sh rollback` 退回升级前的版本。数据不动。

## 包里有什么

`MANIFEST.json`（dsh 版本、每个插件的版本、源码提交号、构建时间）、`SHA256SUMS`、`images/`（dsh 和 PostgreSQL 镜像）、`release/`（预装好的插件目录）、`bin/docker-compose`、`compose/`（compose 文件和参数说明）、`web-auth/`、`selftest/`、`install.sh`。

容量：2 核 4 GiB 起（约 30 路同时回答），建议 4 核 8 GiB（约 50 路）。没有高可用，重启期间服务中断。
