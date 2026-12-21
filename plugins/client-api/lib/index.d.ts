import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type ComponentPayload } from './protocol.ts';
export * from './protocol.ts';
export { ConversationStore, userKey } from './store.ts';
export type { ConversationRecord, MessageRecord } from './store.ts';
declare module '@deepseek-ai/cordis' {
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
    agentPreset: string;
    appName: string;
    componentEventAliases: string[];
    contextKeys: string[];
    pingIntervalMs: number;
    maxBodyBytes: number;
    legacyComponentChannels: string[];
    idleReleaseMs: number;
    maxConcurrentTurns: number;
    maxConcurrentUploads: number;
    fileUrlSeconds: number;
}
export declare const DEFAULT_CONTEXT_KEYS: string[];
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): void;
