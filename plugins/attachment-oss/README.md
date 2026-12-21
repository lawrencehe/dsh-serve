# @dsh-serve/dsh-plugin-attachment-oss

把 dsh 的附件（对话里的图片和文件）存进阿里云 OSS，替换自带的 `attachment-local`。OSS 是准的，本地 `$DSH_HOME/attachments` 只做缓存：缓存清空、换容器后，旧会话里的附件照常能用。业务插件和工作台都不用改，用的仍是 `ctx.attachments`。

## 开关

| 环境变量 | 说明 |
| --- | --- |
| `DSH_SERVE_ATTACHMENT_OSS_BUCKET` | **总开关**：设了就用 OSS，没设就照旧只存本地（只装插件不影响现状） |
| `DSH_SERVE_ATTACHMENT_OSS_ACCESS_KEY_ID` / `_ACCESS_KEY_SECRET` | 密钥。名字里的 `KEY` 不能去掉：dsh 靠它判断起 shell 时要滤掉哪些变量 |
| `DSH_SERVE_ATTACHMENT_OSS_REGION` | **必填**，如 `oss-cn-hangzhou` |
| `DSH_SERVE_ATTACHMENT_OSS_ENDPOINT` | **必填**，服务端读写的地址；和桶同地域的云上机器填内网地址，否则填公网地址 |
| `DSH_SERVE_ATTACHMENT_OSS_PUBLIC_ENDPOINT` | **必填**，给浏览器的签名地址用，填公网地址 |
| `DSH_SERVE_ATTACHMENT_OSS_IMPORT=1` | 启动后在后台把本地已有、OSS 还没有的附件传上去。只读本地文件，可重复跑，结果看日志 |

桶必须是私有的。**退回本地**：去掉 `DSH_SERVE_ATTACHMENT_OSS_BUCKET` 重启；本插件不清理本地文件，同一个数据目录上退回不丢附件。

## 行为

- **写**：本地和 OSS 都成功才返回引用；OSS 失败就是上传失败。
- **读**：本地没有或内容损坏时从 OSS 取回，核对 SHA-256 后写回本地；同一附件同时只下载一次。
- **非图片文件**：dsh 给模型的是本机路径，所以每次调模型前先把这次请求引用、本地又没有的文件取回来；取不到只告警，不中断对话。
- **OSS 不可用或密钥没配**：插件照常加载，纯文字对话和本地已有的附件不受影响。
- **对象路径**：`attachments/v1/objects/…`（图片）、`attachments/v1/file-objects/…`（其他文件），按内容 SHA-256 命名。不限制文件类型和大小（单个对象上限由 OSS 决定）。

给接入层用的两个方法：`publicUrl(kind, ref, options)` 生成临时地址；`identifyUrl(url)` 从地址认出附件，只解析不联网，**不代表有权访问**，归属由调用方自己查。

## 测试

`npm test` 用假 OSS，不联网。真实桶：`scripts/live.mjs` 只测存取，`scripts/e2e.mjs` 用真实 dsh + client-api + 假模型走整条链（对象都放在 `selftest/` 下，跑完删除；要桶的密钥，不进 CI）。升级 dsh 时全部重跑：本插件继承了上游 `LocalAttachmentStore`。

## 已知限制

- 本地缓存不清理；改放 Pod 临时目录之前要先加按容量清理。
- 不删除 OSS 上的对象：相同内容可能被多个会话、多个用户共用。
