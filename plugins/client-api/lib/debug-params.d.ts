import type { Context } from '@deepseek-ai/cordis';
export interface DebugField {
    key: string;
    label?: string;
    options?: {
        value: string;
        label?: string;
    }[];
}
export interface DebugParamsConfig {
    enabled: boolean;
    users: string[];
    anyUser: boolean;
    fields: DebugField[];
    allowCustom: boolean;
}
export interface DebugParams {
    sessionId: string;
    inputs: Record<string, string>;
    /** 工作台账号，只用来查是谁设的 */
    by: string;
    updatedAt: number;
    /** 首条消息已经发出。会话不在内存里时靠它判断 */
    locked?: boolean;
}
export declare const DEBUG_PARAMS_PATH = "/dsh-serve/debug-params";
export declare const userAllowed: (user: string, config: DebugParamsConfig) => boolean;
/** 只收配置里有的字段（allowCustom 时另收自定义的）；下拉字段只收列出的取值；空值等于没填 */
export declare function checkInputs(raw: unknown, config: DebugParamsConfig): Record<string, string>;
export interface DebugParamsHost {
    dir: string;
    config: DebugParamsConfig;
    /** 能在配置页上改，每次现取 */
    contextKeys(): readonly string[];
    /** 是不是经 client-api 建的用户会话；查不了就抛错 */
    isClientSession(id: string): Promise<boolean>;
}
export interface DebugParamsService {
    /** 这个会话正在回答时的调试参数 */
    active(sessionId: string): {
        user?: string;
        inputs: Record<string, string>;
    } | undefined;
}
export declare function installDebugParams(ctx: Context, host: DebugParamsHost): DebugParamsService;
