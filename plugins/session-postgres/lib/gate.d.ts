/**
 * 启动闸门：连库、建表、导入在后台做，失败自动重试；没就绪前，用到库的操作在这里等。
 *
 * 为什么不等就绪了再提供服务：dsh 没有 sessionPersistence 时新建会话不报错，只存内存，重启就丢。
 * 对外接口往往比会话后端先就绪，所以服务必须先占住位置，让早到的请求等待或明确失败。
 */
export declare class Gate {
    private ready;
    private stopped;
    private lastError;
    private readonly deadline;
    private readonly waiters;
    private readonly running;
    private wake;
    /** graceMs 内失败也继续等（给库一点恢复时间）；过了之后只要最近一次是失败的，就立刻报错 */
    constructor(init: () => Promise<void>, graceMs: number, onFailure: (error: Error, nextRetryMs: number) => void);
    /** patient：不受宽限期限制，一直等到就绪 */
    wait(signal?: AbortSignal, patient?: boolean): Promise<void>;
    stop(): Promise<void>;
    private run;
    private notify;
}
