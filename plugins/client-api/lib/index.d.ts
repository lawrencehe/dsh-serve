import { type Context, type Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type ComponentPayload } from './protocol.ts';
import { type DebugParamsConfig } from './debug-params.ts';
export * from './protocol.ts';
export { ConversationStore, userKey } from './store.ts';
export type { ConversationRecord, MessageRecord } from './store.ts';
/** 当前这一轮是谁在问。业务插件在工具执行时现取，不要在启动时取、不要缓存 */
export interface TurnUserService {
    /**
     * sessionId：会话 id，工具里是 exec.agent.id。返回网关认定的 user 原文。
     * 没有正在进行的网关请求（已结束、已停止、网页工作台里的对话、子 agent 的会话）时返回 undefined，调用方必须拒绝，不能退回固定账号。
     */
    getUser(sessionId: string): string | undefined;
    /** 这一轮的 inputs（机型、语种等）。来自网关请求，或研发在工作台上设的调试参数；没有时返回 undefined */
    getInputs(sessionId: string): Readonly<Record<string, unknown>> | undefined;
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        /** 用 ctx.get('dshServeTurnUser') 取：没装本插件时是 undefined */
        dshServeTurnUser: TurnUserService;
    }
    interface Events {
        /** 业务插件直接发一个组件。没有网关请求在等这个会话时（如网页端聊天）没人接收，等于空操作 */
        'dsh-serve/component'(payload: ComponentPayload): void;
    }
}
export declare const name = "dsh-serve-client-api";
/** agentPresets、credentials、sessions、workspaceRegistry 都是可选的：没有就退回（不挂 preset / 读环境变量 / 不显式 flush / 不登记工作区） */
export declare const inject: string[];
export interface Config {
    apiKeyEnv: string;
    routePrefix: string;
    dataDir?: string;
    cwd?: string;
    registerUserWorkspaces: boolean;
    /** Volatile 的几项能在配置页上改，用的时候每次 .get() 现取，不要存起来 */
    agentPreset: Volatile<string>;
    appName: string;
    componentEventAliases: Volatile<string[]>;
    contextKeys: Volatile<string[]>;
    turnKeys: Volatile<string[]>;
    pingIntervalMs: number;
    maxBodyBytes: number;
    legacyComponentChannels: string[];
    idleReleaseMs: number;
    maxConcurrentTurns: number;
    maxConcurrentUploads: number;
    fileUrlSeconds: number;
    clientSessionsReadonly: boolean;
    debugParams: DebugParamsConfig;
    gzipRequestUrls: string[];
    configPage: {
        route: string;
        admins: string[];
    };
}
/** 写在配置文件里的样子：全部可以省略 */
export type ConfigInput = Partial<Omit<Config, 'agentPreset' | 'componentEventAliases' | 'contextKeys' | 'turnKeys'>> & {
    agentPreset?: string;
    componentEventAliases?: string[];
    contextKeys?: string[];
    turnKeys?: string[];
};
export declare const DEFAULT_CONTEXT_KEYS: string[];
/** interaction：用户在组件（选项、表单、上传）上的操作数据 */
export declare const DEFAULT_TURN_KEYS: string[];
export declare const Config: z<ConfigInput, Config>;
export declare function apply(ctx: Context, config: Config): void;
