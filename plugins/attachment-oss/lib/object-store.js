import OSS from 'ali-oss';
export class ObjectNotFoundError extends Error {
}
const isMissing = (error) => {
    const e = error;
    return e?.code === 'NoSuchKey' || e?.status === 404 && e.code !== 'NoSuchBucket';
};
export class OssObjectStore {
    options;
    clients = new Map();
    constructor(options) { this.options = options; }
    async put(key, path, contentType) {
        await this.client(this.options.endpoint).put(key, path, { mime: contentType, timeout: this.options.timeoutMs });
    }
    async get(key) {
        try {
            const { stream } = await this.client(this.options.endpoint).getStream(key, { timeout: this.options.timeoutMs });
            return stream;
        }
        catch (error) {
            if (isMissing(error))
                throw new ObjectNotFoundError('OSS 里没有 ' + key, { cause: error });
            throw error;
        }
    }
    async exists(key) {
        try {
            await this.client(this.options.endpoint).head(key, { timeout: this.options.timeoutMs });
            return true;
        }
        catch (error) {
            if (isMissing(error))
                return false;
            throw error;
        }
    }
    async signedUrl(key, { expiresSeconds, filename }) {
        const queries = filename === undefined ? undefined
            : { 'response-content-disposition': "attachment; filename*=UTF-8''" + encodeRfc5987(filename) };
        return this.client(this.options.publicEndpoint).signatureUrlV4('GET', expiresSeconds, queries && { queries }, key);
    }
    keyFromUrl(url) {
        if (!URL.canParse(url))
            return undefined;
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.hostname !== this.options.bucket + '.' + this.options.publicEndpoint)
            return undefined;
        try {
            return decodeURIComponent(parsed.pathname.slice(1));
        }
        catch {
            return undefined; /* 百分号编码不合法 */
        }
    }
    client(endpoint) {
        const cached = this.clients.get(endpoint);
        if (cached)
            return cached;
        const accessKeyId = this.options.accessKeyId(), accessKeySecret = this.options.accessKeySecret();
        if (!accessKeyId || !accessKeySecret)
            throw new Error('OSS 访问密钥没有设置');
        const client = new OSS({
            bucket: this.options.bucket, region: this.options.region, endpoint: 'https://' + endpoint, accessKeyId, accessKeySecret,
            secure: true, authorizationV4: true, timeout: this.options.timeoutMs,
        });
        this.clients.set(endpoint, client);
        return client;
    }
}
const encodeRfc5987 = (value) => encodeURIComponent(value).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
