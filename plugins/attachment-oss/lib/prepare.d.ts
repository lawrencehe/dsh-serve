/** 调模型之前，把这次请求引用、本地又没有的文件取回来：dsh 给模型的是本机路径，而且取路径是同步的 */
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
export declare function fileRefs(messages: GenerateOptions['messages']): FileAttachmentRef[];
/** 取不到只告警，不中断对话：模型读那个路径时会得到明确的失败 */
export declare function prepareFiles(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>, ensure: (ref: FileAttachmentRef, signal?: AbortSignal) => Promise<void>, warn: (message: string) => void): AsyncIterable<StreamChunk>;
export declare function describe(error: unknown): string;
