export type CastLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface CastLogEntry {
  ts: string;
  level: CastLogLevel;
  scope: string;
  message: string;
  details?: string;
}

const MAX_LOG_ENTRIES = 200;

const formatDetails = (data: unknown): string | undefined => {
  if (data === undefined) return undefined;
  if (typeof data === 'string') return data;
  if (data instanceof Error) return data.stack ?? data.message;
  try {
    return JSON.stringify(data);
  } catch {
    return '[unserializable]';
  }
};

export class CastLogger {
  private entries: CastLogEntry[] = [];
  private listeners = new Set<(entry: CastLogEntry) => void>();
  private debugEnabled: boolean;

  constructor(debugEnabled = false) {
    this.debugEnabled = debugEnabled;
  }

  public isDebugEnabled(): boolean {
    return this.debugEnabled;
  }

  public setDebugEnabled(enabled: boolean): void {
    this.debugEnabled = enabled;
  }

  public onEntry(listener: (entry: CastLogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getEntries(): CastLogEntry[] {
    return [...this.entries];
  }

  public clear(): void {
    this.entries = [];
  }

  public log(
    level: CastLogLevel,
    scope: string,
    message: string,
    data?: unknown,
  ): void {
    if (level === 'debug' && !this.debugEnabled) {
      return;
    }

    const now = new Date();
    const ts = now.toISOString().slice(11, 23);
    const details = formatDetails(data);
    const entry: CastLogEntry = { ts, level, scope, message, details };

    this.entries.push(entry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.shift();
    }

    const prefix = `[device-cast][${ts}][${scope}]`;
    if (level === 'error') {
      console.error(prefix, message, details ?? '');
    } else if (level === 'warn') {
      console.warn(prefix, message, details ?? '');
    } else if (this.debugEnabled) {
      console.log(prefix, message, details ?? '');
    }

    for (const listener of this.listeners) {
      listener(entry);
    }
  }

  public debug(scope: string, message: string, data?: unknown): void {
    this.log('debug', scope, message, data);
  }

  public info(scope: string, message: string, data?: unknown): void {
    this.log('info', scope, message, data);
  }

  public warn(scope: string, message: string, data?: unknown): void {
    this.log('warn', scope, message, data);
  }

  public error(scope: string, message: string, data?: unknown): void {
    this.log('error', scope, message, data);
  }
}
