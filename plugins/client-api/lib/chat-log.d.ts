import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
export interface TurnResult {
    sessionId: string;
    messageId: string;
    /** 正文字数和组件数；都是 0 就是空白回答 */
    chars: number;
    components: number;
    /** 用户点了停止 */
    stopped: boolean;
    /** 这一轮出的错。已经有部分内容时接口按正常结束返回，这里仍记成出错 */
    error?: unknown;
    /** dsh 给的结束原因（completed / aborted / max-tokens 等） */
    reason?: string;
}
export interface ChatLog {
    received(fields: {
        user: string;
        sessionId: string;
        chars: number;
        files: number;
        streaming: boolean;
    }): void;
    rejected(status: number, code: string): void;
    finished(result: TurnResult): void;
    /** 没走到正常结束就出错了（建会话失败、存储不通等）。stopping：服务正在停，这时的错误是停止造成的，不算故障 */
    failed(error: unknown, status: number, at?: {
        sessionId?: string;
        stopping?: boolean;
    }): void;
}
export declare function startChatLog(ctx: Context, req: IncomingMessage, res: ServerResponse): ChatLog;
