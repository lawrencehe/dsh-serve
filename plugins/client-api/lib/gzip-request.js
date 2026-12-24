/**
 * 发往指定地址的模型请求，正文用 gzip 压缩并带上标准的 Content-Encoding: gzip（配置 gzipRequestUrls，默认不开）。
 *
 * 模型接口前面有 Web 应用防火墙时，提示词里的「#」「or」「换行加等号」凑在一起会被误判成 SQL 注入而返回 403。
 * 压缩后防火墙看不到这些字符；对端按 HTTP 标准解压，得到的还是原来的请求。对端必须支持解压，否则所有请求都会失败。
 *
 * 做法：包住全局 fetch。模型 SDK 每次请求都现取全局 fetch，所以客户端、工作台、业务插件发起的模型请求都覆盖得到。
 * 这段代码站在所有模型请求的主流程上：只换请求体，不碰响应和中断信号；任何拿不准的情况一律原样放行。
 */
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
const compress = promisify(gzip);
/** 配置里的地址必须是完整的 http(s) 地址；路径按整段比，/v1 不会匹配到 /v10 */
export function urlMatcher(urls) {
    const rules = urls.map((raw) => {
        const u = new URL(raw);
        if (!/^https?:$/.test(u.protocol))
            throw new Error('gzipRequestUrls 只支持 http(s) 地址：' + raw);
        return { origin: u.origin, path: u.pathname.replace(/\/+$/, '') };
    });
    return (url) => {
        if (!URL.canParse(url))
            return false;
        const u = new URL(url);
        return rules.some((r) => u.origin === r.origin && (u.pathname === r.path || u.pathname.startsWith(r.path + '/')));
    };
}
export function gzipFetch(next, matches) {
    return async (input, init) => {
        if (typeof init?.body !== 'string' || input instanceof Request || !matches(String(input)))
            return next(input, init);
        const headers = new Headers(init.headers);
        if (!/\bjson\b/i.test(headers.get('content-type') ?? '') || headers.has('content-encoding'))
            return next(input, init);
        const body = new Uint8Array(await compress(init.body));
        headers.set('content-encoding', 'gzip');
        headers.delete('content-length'); // 长度变了，由 fetch 重新算
        return next(input, { ...init, headers, body });
    };
}
export function installGzipRequest(ctx, urls) {
    if (!urls.length)
        return;
    const matches = urlMatcher(urls);
    ctx.effect(() => {
        const original = globalThis.fetch;
        let active = true;
        const wrapped = gzipFetch(original, (url) => active && matches(url));
        globalThis.fetch = wrapped;
        return () => {
            active = false; // 别人在外面又包了一层时撤不下来，至少不再改请求
            if (globalThis.fetch === wrapped)
                globalThis.fetch = original;
        };
    }, 'client-api.gzip-request');
}
