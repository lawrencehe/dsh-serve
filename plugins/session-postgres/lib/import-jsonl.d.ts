import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import type { PgStore } from './store.ts';
export interface ImportResult {
    imported: number;
    skipped: number;
    failed: {
        id: string;
        error: string;
    }[];
}
export declare function importJsonl(source: Pick<SessionPersistence, 'list' | 'open'>, store: PgStore): Promise<ImportResult>;
