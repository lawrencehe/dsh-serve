/**
 * 工作台上的用户会话只读：dsh 自带网页（工作台）的调用都经过 typertGateway，client-api 自己直接用 ctx.agents，不经过。
 * 所以在网关入口 prepareInvocation 上拦：它在恢复会话、写入消息之前，一问一答和流式调用都走它，还能返回自己的错误，页面会直接弹出来。
 *
 * 允许的列在 READS 里，没列出的一律拒绝，dsh 以后新增的写方法默认就是拒绝。
 * 查不到归属（库断、超时）时：写操作拒绝，读操作照常但不恢复会话。
 *
 * prepareInvocation 是上游的内部方法，升级 dsh 时可能改名：不在就记错误日志、只读失效，不影响用户端接口。
 * 这防的是误操作，不是安全隔离：工作台账号有终端权限。
 */
import { type Context } from '@deepseek-ai/cordis';
export declare const READONLY_MESSAGE = "\u8FD9\u662F\u7528\u6237\u7684\u4F1A\u8BDD\uFF0C\u5DE5\u4F5C\u53F0\u53EA\u80FD\u67E5\u770B\uFF1B\u9700\u8981\u8C03\u8BD5\u8BF7\u5206\u53C9\u6210\u65B0\u4F1A\u8BDD";
export declare const UNKNOWN_MESSAGE = "\u6682\u65F6\u65E0\u6CD5\u786E\u8BA4\u4F1A\u8BDD\u5F52\u5C5E\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5";
/** 这次调用指向哪些会话 */
export declare function sessionIdsOf(args: Record<string, unknown>, lookupWires?: readonly string[]): string[];
/**
 * ownsAny：这些会话里有没有经 client-api 建的（已删除的也算）；查不了就抛错。
 * 要在 typertGateway 可用之后调用。
 */
export declare function guardWorkbench(ctx: Context, ownsAny: (ids: string[]) => Promise<boolean>): void;
