import type { Context } from '@deepseek-ai/cordis';
/** 配置里的地址必须是完整的 http(s) 地址；路径按整段比，/v1 不会匹配到 /v10 */
export declare function urlMatcher(urls: readonly string[]): (url: string) => boolean;
export declare function gzipFetch(next: typeof fetch, matches: (url: string) => boolean): typeof fetch;
export declare function installGzipRequest(ctx: Context, urls: readonly string[]): void;
