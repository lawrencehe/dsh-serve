/**
 * @dsh-serve/dsh-plugin-component-debug：联调用。业务插件用 ctx.emit('dsh-serve/component', …) 发的组件只有 client-api 接收，
 * dsh 网页端看不到。本插件把每个组件记进所在会话，网页端可展开查看原始数据或开启图表预览。
 *
 * 用 dsh 的「插件记录」（appendPluginRecord）写入：带 ignorable 标记，不进模型上下文，也不进发给 App / H5 的正文；
 * 卸载本插件后旧会话照常打开。dsh 把这个接口标为实验性，升级 dsh 时要重跑 README「验证」。
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type ComponentRecord } from './record.ts';
declare module '@deepseek-ai/cordis' {
    interface Events {
        'dsh-serve/component'(payload: {
            sessionId: string;
            type: string;
            scene?: string;
            data?: unknown;
        }): void;
    }
}
declare module '@deepseek-ai/dsh-session/types' {
    interface PluginRecordMap {
        'plugin:dsh-serve/component': ComponentRecord;
    }
}
export declare const name = "dsh-serve-component-debug";
export declare const inject: string[];
export interface Config {
    maxDataChars: number;
    componentEventAliases?: string[];
}
export declare const Config: z<Config>;
export declare function apply(ctx: Context, config: Config): void;
