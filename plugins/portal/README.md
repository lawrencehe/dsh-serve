# 平台页面入口 portal

工作台左侧栏加一行「平台页面」，点开后主区域按分组列出全部子页面，点卡片在新标签页打开。以后新增的页面都登记到这里，不用再记网址。

## 登记一个页面

**插件里的页面**：在注册路由的旁边加一段。插件停用或卸载，卡片跟着消失；没装 `portal` 时这一段不执行，不影响插件。

```js
ctx.inject(['dshServePages'], (c) => {
  c.effect(() => c.dshServePages.register({
    path: '/my-page/', title: '页面名称', group: 'business', description: '一句话说明能做什么',
  }), 'my-plugin: portal entry')
})
```

不要把 `dshServePages` 写进插件顶层的 `inject`：那样没装 `portal` 的环境里整个插件都不会启动。

**独立服务的页面**（不是 dsh 插件，经登录代理转发的）：写进部署方的 `cordis.patch.yml`，改完重启 dsh。每个环境只写自己部署了的。

```yaml
- id: dsh-serve-portal
  config:
    links:
      - {path: /usage/, title: 用户经营数据, group: monitor, order: 20, description: 日活、会话数、提问数}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 以 `/` 开头的本站路径，或 http(s) 地址。插件的 `route` 可配时用配置后的值 |
| `title` | 是 | 卡片名称 |
| `group` | 否 | `monitor` 监控与数据、`release` 插件与发布、`business` 业务工具、`other` 其他（默认；认不出的也归这里）。要加分组改 `lib/pages.js` 的 `GROUPS` |
| `description` | 否 | 一句话说明 |
| `owner` | 否 | 负责人或团队，显示在地址后面 |
| `order` | 否 | 组内顺序，小的在前，默认 100 |

页面自己在顶部放一个「← 返回工作台」链接（`<a href="/">`）。接口、文件下载这类不给人直接打开的路由不登记。

## 实现

- `lib/index.js`：提供服务 `dshServePages`，清单接口 `GET /dsh-serve/pages`（要登录）。`links` 里写错的一条跳过并记告警，不影响其他。
- `lib/client.js`：浏览器端，手写、不经构建。用 dsh 的插槽 `sidebar.panellist`（侧栏的行）和 `main`（主区域面板），两处用同一个 id。
- `lib/pages.js`：校验、分组、排序，单元测试 `node --test plugins/portal/tests/`。

## 已知限制

- 只是入口，不做权限：登录了的账号看到的一样，能做什么由各页面自己控制。
- 不检查页面能不能打开；独立服务停了，卡片还在。
- 清单在打开面板时取一次，之后新登记的要切走再切回来。
- 用户可以在侧栏把这一行取消固定，收进「更多」，刷新后恢复（dsh 自带的行为）。
- 升级 dsh 后要在浏览器里看一眼入口还在不在：插槽是上游界面的一部分，可能变。入口坏了时各页面的网址照常能打开。
