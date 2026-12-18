import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  stripTerminalSequences,
  type ProgramStatus,
  type Terminal,
} from '@earendil-works/pi-tui';
import {
  resolveRuntimePaths,
  type RuntimePaths,
  type TildeEvent,
  type TildeRpcMethod,
  type TildeRpcMethods,
} from '@tilde/protocol';
import {
  DaemonRpcError,
  DaemonUnavailableError,
  type DaemonClient,
} from './client.js';

export async function makeTempPaths(): Promise<{
  root: string;
  paths: RuntimePaths;
  env: NodeJS.ProcessEnv;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-cli-test-'));
  const env: NodeJS.ProcessEnv = {
    HOME: path.join(root, 'home'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_RUNTIME_DIR: path.join(root, 'runtime'),
  };
  const paths = resolveRuntimePaths(env);
  return { root, paths, env };
}

export interface RecordedRpcCall {
  method: TildeRpcMethod;
  params: unknown;
}

type FakeRpcHandler<M extends TildeRpcMethod> = (
  params: TildeRpcMethods[M]['params'],
) => TildeRpcMethods[M]['result'] | Promise<TildeRpcMethods[M]['result']>;

export class FakeDaemonClient implements DaemonClient {
  readonly calls: RecordedRpcCall[] = [];
  private readonly handlers = new Map<TildeRpcMethod, (params: unknown) => unknown>();
  private readonly eventListeners = new Set<(event: TildeEvent) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly pendingRejects = new Set<(err: Error) => void>();
  private closed = false;

  respond<M extends TildeRpcMethod>(method: M, fn: FakeRpcHandler<M>): this {
    this.handlers.set(method, (params) => fn(params as TildeRpcMethods[M]['params']));
    return this;
  }

  emit(event: TildeEvent): void {
    for (const listener of [...this.eventListeners]) {
      listener(event);
    }
  }

  disconnect(error?: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const reason = error ? `Daemon disconnected: ${error.message}` : 'Daemon disconnected';
    for (const reject of [...this.pendingRejects]) {
      reject(new DaemonUnavailableError(reason));
    }
    this.pendingRejects.clear();
    for (const listener of [...this.closeListeners]) {
      listener(error);
    }
  }

  call<M extends TildeRpcMethod>(
    method: M,
    params: TildeRpcMethods[M]['params'],
    _options?: { timeoutMs?: number },
  ): Promise<TildeRpcMethods[M]['result']> {
    this.calls.push({ method, params });
    if (this.closed) {
      return Promise.reject(new DaemonUnavailableError('Daemon connection is closed'));
    }

    const handler = this.handlers.get(method);
    if (!handler) {
      return Promise.reject(
        new DaemonRpcError(`No fake handler registered for ${method}`, -32601, 'METHOD_NOT_FOUND'),
      );
    }

    return new Promise<TildeRpcMethods[M]['result']>((resolve, reject) => {
      let settled = false;
      const failPending = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingRejects.delete(failPending);
        reject(err);
      };
      this.pendingRejects.add(failPending);

      Promise.resolve()
        .then(() => handler(params))
        .then(
          (result) => {
            if (settled) {
              return;
            }
            settled = true;
            this.pendingRejects.delete(failPending);
            resolve(result as TildeRpcMethods[M]['result']);
          },
          (err: unknown) => {
            if (settled) {
              return;
            }
            settled = true;
            this.pendingRejects.delete(failPending);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
    });
  }

  onEvent(listener: (event: TildeEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    this.disconnect();
  }
}

export class FakeTerminal implements Terminal {
  readonly writes: string[] = [];
  startCount = 0;
  stopCount = 0;

  private _columns: number;
  private _rows: number;
  private readonly _kittyProtocolActive: boolean;
  private inputHandler?: (data: string) => void;
  private resizeHandler?: () => void;

  constructor(options?: { columns?: number; rows?: number; kittyProtocolActive?: boolean }) {
    this._columns = options?.columns ?? 80;
    this._rows = options?.rows ?? 24;
    this._kittyProtocolActive = options?.kittyProtocolActive ?? false;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.startCount += 1;
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
  }

  stop(): void {
    this.stopCount += 1;
    this.inputHandler = undefined;
    this.resizeHandler = undefined;
  }

  async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
    return;
  }

  write(data: string): void {
    this.writes.push(data);
  }

  type(data: string): void {
    this.inputHandler?.(data);
  }

  resize(columns: number, rows: number): void {
    this._columns = columns;
    this._rows = rows;
    this.resizeHandler?.();
  }

  output(): string {
    // Strip VT/DEC sequences (e.g. ?2026h/?2026l) first since pi-tui's
    // stripTerminalSequences only terminates CSI scans on m/G/K/H/J, then run
    // stripTerminalSequences for pi-tui APC sequences such as cursor markers.
    return stripTerminalSequences(stripVTControlCharacters(this.writes.join('')));
  }

  get columns(): number {
    return this._columns;
  }

  get rows(): number {
    return this._rows;
  }

  get kittyProtocolActive(): boolean {
    return this._kittyProtocolActive;
  }

  moveBy(_lines: number): void {}

  hideCursor(): void {}

  showCursor(): void {}

  clearLine(): void {}

  clearFromCursor(): void {}

  clearScreen(): void {}

  setTitle(_title: string): void {}

  setProgress(_active: boolean): void {}

  setProgramStatus(_status: ProgramStatus): void {}
}
