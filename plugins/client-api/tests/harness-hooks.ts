/** plugin.test.ts 每次起一套新环境前调用；PG 模式用它换一个空库，和文件版「每次一个新目录」对应 */
export const harnessHooks: { beforeStart?: () => Promise<void> } = {}
