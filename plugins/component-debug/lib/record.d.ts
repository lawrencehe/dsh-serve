/**
 * 把业务插件发的组件整理成一条调试记录，并按 client-api 的规则判断它能不能下发。只有纯函数，不依赖 dsh。
 *
 * 规则与 plugins/client-api/src/protocol.ts 的 emittedComponent / parseComponent 相同。各插件单独安装，不能互相引用，
 * 所以这里另写一份；tests/record.test.ts 拿两边逐例对比，client-api 改了规则而这里没跟上时测试会失败。
 */
/** 会话记录里的事件名，网页端按它识别 */
export declare const RECORD_TYPE = "plugin:dsh-serve/component";
export interface ComponentRecord {
    /** 插件给的 type 原样显示；不是字符串时转成文字 */
    type: string;
    scene?: string;
    data: unknown;
    /** 本地浏览器展示进度时用的轮次。 */
    turn?: number;
    /** 有值表示 client-api 不会下发，内容是原因 */
    problem?: string;
    /** 会下发，但有内容对不上：多余字段被去掉、scene 无效、内容过长没有完整记录等 */
    notes?: string[];
}
export declare const RESERVED_EVENTS: ReadonlySet<string>;
/** 整理一个组件。不抛错；data 先转一遍 JSON，记录的就是前端会收到的内容 */
export declare function toRecord(payload: Record<string, unknown>, maxDataChars: number): ComponentRecord;
