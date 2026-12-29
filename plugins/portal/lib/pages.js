/** 页面清单：登记、校验、按分组排好。不依赖 dsh，单元测试直接测。 */

/** 分组和显示顺序。认不出的分组归到 other */
export const GROUPS = [
  { id: 'monitor', title: '监控与数据' },
  { id: 'release', title: '插件与发布' },
  { id: 'business', title: '业务工具' },
  { id: 'other', title: '其他' },
]

/** 校验并整理一条登记；不合格抛错，错误里说清缺什么 */
export function toPage(input) {
  const text = (key) => (typeof input?.[key] === 'string' ? input[key].trim() : '')
  const path = text('path'), title = text('title')
  if (!title) throw new Error('页面缺 title（path=' + path + '）')
  // 只收本站路径和 http(s) 地址：地址会直接成为链接，不能放进 javascript: 之类
  if (!/^\/(?![/\\])/.test(path) && !/^https?:\/\//i.test(path)) throw new Error('页面「' + title + '」的 path 要以 / 开头，或是 http(s) 地址：' + path)
  const group = GROUPS.some((g) => g.id === text('group')) ? text('group') : 'other'
  const order = Number(input.order ?? 100)
  return { path, title, description: text('description'), group, owner: text('owner'), order: Number.isFinite(order) ? order : 100 }
}

export function createPages() {
  const entries = new Set()
  return {
    /** 登记一个页面，返回撤销函数 */
    register(input) {
      const entry = toPage(input)
      entries.add(entry)
      return () => { entries.delete(entry) }
    },
    /** 有页面的分组，组内按 order、再按名称；同一地址登记多次只留最后一次 */
    groups() {
      const byPath = new Map([...entries].map((page) => [page.path, page]))
      const pages = [...byPath.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN'))
      return GROUPS.map((g) => ({ ...g, pages: pages.filter((p) => p.group === g.id) })).filter((g) => g.pages.length)
    },
  }
}
