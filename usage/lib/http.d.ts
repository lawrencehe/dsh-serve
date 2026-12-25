import { type Server } from 'node:http';
import type { UsageConfig } from './config.ts';
import type { UsageStore } from './store.ts';
export declare function trusted(header: string | string[] | undefined, key: string): boolean;
export declare function createHttp(config: UsageConfig, store: Pick<UsageStore, 'summary'>, onError: (e: unknown) => void): Server;
