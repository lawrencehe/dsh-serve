# 协作约定

本仓库是 DSH Serve 的通用部分，多个项目共用，**公开**。给人和 AI 助手看的规矩都在这里。

## 改代码时

- **文档跟着改，同一次提交**：设计、接口、配置项、环境变量、故障表现、步骤有变化的，改 `docs/DSH-Serve.md` 对应章节和该插件的 `README.md`。架构和设计只在 `docs/DSH-Serve.md` 写全，别处链接过去。
- **新增插件**：放 `plugins/<目录>`，包名 `@dsh-serve/dsh-plugin-<目录>`，插件 id `dsh-serve-<目录>`，环境变量前缀 `DSH_SERVE_`；加进 `package.json` 的 `dshServe.installOrder`、根 `README.md` 的目录表和 `docs/DSH-Serve.md` 第三节。`plugins/` 下的统称「服务化插件」。
- **新增页面**：插件或独立服务提供了给人在浏览器里打开的页面，同一次提交里登记到工作台的「平台页面」入口：插件用 `ctx.inject(['dshServePages'], …)` 登记，独立服务写进部署配置 `dsh-serve-portal` 的 `links`；页面顶部放「← 返回工作台」。写法见 `plugins/portal/README.md`。纯接口和文件下载不登记。
- **改完跑检查**：`npm ci && node scripts/check.mjs`（连库用例要 `DSH_SERVE_TEST_PG_URL`）；动了安装或配置再跑 `DSH_BIN=$(command -v dsh) bash scripts/smoke-install.sh`。TypeScript 插件的 `lib/` 是提交进仓库的构建产物，改 `src/` 后要重新构建。
- **本仓库的测试集是「目标域题目」**：每个插件有没有把它该做的事做对，用真实 dsh + 假模型跑，清单在 `tests/README.md`。新增或改了功能要补对应的题目并进 CI。装到具体项目之后的验收题目不放这里，放各项目自己的仓库（`deploy/acceptance/` 只是参考实现）。
- **不为了让测试通过而改测试**；修问题的同时加回归用例，先在旧代码上红、修复后绿。
- **站在主流程上的代码不轻易改**：绝大多数插件代码出错只影响自己的功能，少数几处出错会影响所有回答（现在有 `plugins/metrics/lib/passthrough.js`：每一次模型请求的每一片都经过它；`plugins/client-api/src/gzip-request.ts`：配置开启后每一次模型请求的正文都经过它；`plugins/ops-log/lib/projection-guard.js`：每个会话每条事件的投影折叠结果都经过它）。这类代码单独成文件、保持很小、配专门的题目；要改先补题目，改完按该插件 README 写的清单全跑，提交说明里写明。
- **行为有变化就升版本号**，并在提交说明里写清对已部署项目的影响（新增必填配置、改了默认值、改了事件或请求头的名字）。

## 不能进这个仓库的

任何具体项目或客户的名字、域名、IP、云资源 ID、账号、密钥、人名、内部日期流水；业务代码、业务数据、业务提示词。示例里的地址用占位或 `example.com`。

## 分支

`main` 是各项目共用的基线，只放通用的改动。只对某个项目有意义的，做成配置项，或放 `project/<项目名>` 分支并定期合入 `main`。各项目按 40 位提交号安装，`main` 往前走不会影响已部署的项目。

## 验证程度要写实

没在真实集群上跑过的脚本、没实测的结论，在文档里写明「未验证」，不要写成已经可用。
