import type { Context } from '@deepseek-ai/cordis';
export type FieldValue = string | readonly string[];
export interface ConfigField {
    key: string;
    /** preset：从已有的预设里选一个；list：一组名字，一行一个 */
    kind: 'preset' | 'list';
    title: string;
    help: string;
    /** list 用：每一项的格式和说明、最多几项 */
    pattern?: RegExp;
    format?: string;
    max?: number;
}
export declare const FIELDS: readonly ConfigField[];
export interface PresetRow {
    id: string;
    name?: string;
    broken?: string;
}
export declare class Rejected extends Error {
    readonly status: number;
    constructor(status: number, message: string);
}
/** 检查并整理要改的值；只返回传了的项。presets 为 null 表示没有预设服务，不核对 */
export declare function checkPatch(raw: unknown, presets: readonly PresetRow[] | null): Record<string, FieldValue>;
/** 页面顶部的告警：这些情况下客户端多半用不了 */
export declare function warningsOf(preset: string, presets: readonly PresetRow[] | null): string[];
export interface ConfigPageHost {
    route: string;
    admins: readonly string[];
    /** 修改记录文件，一行一条 */
    historyFile: string;
    current(): Record<string, FieldValue>;
}
export interface ConfigChange {
    ts: string;
    by: string | null;
    changes: Record<string, {
        from: FieldValue;
        to: FieldValue;
    }>;
}
export declare function installConfigPage(ctx: Context, host: ConfigPageHost): void;
