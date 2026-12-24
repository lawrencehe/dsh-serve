export const toAsciiJson = (text) => text.replace(/[^\x00-\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
/** 配置里的地址必须是完整的 http(s) 地址；路径按整段比，/v1 不会匹配到 /v10 */
export function urlMatcher(urls) {
    const rules = urls.map((raw) => {
        const u = new URL(raw);
        if (!/^https?:$/.test(u.protocol))
            throw new Error('asciiRequestUrls 只支持 http(s) 地址：' + raw);
        return { origin: u.origin, path: u.pathname.replace(/\/+$/, '') };
    });
    return (url) => {
        if (!URL.canParse(url))
            return false;
        const u = new URL(url);
        return rules.some((r) => u.origin === r.origin && (u.pathname === r.path || u.pathname.startsWith(r.path + '/')));
    };
}
export function asciiFetch(next, matches) {
    return (input, init) => {
        if (typeof init?.body !== 'string' || input instanceof Request || !matches(String(input)))
            return next(input, init);
        const headers = new Headers(init.headers);
        if (!/\bjson\b/i.test(headers.get('content-type') ?? ''))
            return next(input, init);
        headers.delete('content-length'); // 长度变了，由 fetch 重新算
        return next(input, { ...init, headers, body: toAsciiJson(init.body) });
    };
}
export function installAsciiRequest(ctx, urls) {
    if (!urls.length)
        return;
    const matches = urlMatcher(urls);
    ctx.effect(() => {
        const original = globalThis.fetch;
        let active = true;
        const wrapped = asciiFetch(original, (url) => active && matches(url));
        globalThis.fetch = wrapped;
        return () => {
            active = false; // 别人在外面又包了一层时撤不下来，至少不再改请求
            if (globalThis.fetch === wrapped)
                globalThis.fetch = original;
        };
    }, 'client-api.ascii-request');
}
