declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function readdir(path: string): Promise<string[]>;
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  export function writeFile(path: string, data: string | Uint8Array): Promise<void>;
}
declare module 'node:path' {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
}
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function writeFileSync(path: string, data: string): void;
  export function mkdtempSync(prefix: string): string;
  export function symlinkSync(target: string, path: string): void;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
}
declare module 'node:os' {
  export function tmpdir(): string;
}
declare module 'node:child_process' {
  export function spawnSync(
    command: string,
    args: string[],
    options: { cwd: string; encoding: 'utf8'; env: Record<string, string | undefined> },
  ): { status: number | null; stdout: string; stderr: string };
  export type ChildProcess = {
    stdout: { on(event: 'data', listener: (chunk: Uint8Array) => void): void };
    once(event: 'error', listener: (error: Error) => void): void;
    once(event: 'exit', listener: (code: number | null) => void): void;
    kill(): boolean;
  };
  export function spawn(
    command: string,
    args: string[],
    options: { env: Record<string, string | undefined>; stdio: ['ignore', 'pipe', 'inherit'] },
  ): ChildProcess;
}
declare module 'node:util' {
  export function parseArgs<Name extends string>(config: {
    args: string[];
    allowPositionals: boolean;
    options: Record<Name, { type: 'string' }>;
  }): { values: Partial<Record<Name, string>>; positionals: string[] };
}
declare module 'node:crypto' {
  type Hash = { update(data: string | Uint8Array): Hash; digest(encoding: 'hex'): string };
  export function createHash(algorithm: 'sha256'): Hash;
}
declare module 'node:zlib' {
  export function crc32(data: Uint8Array): number;
  export function deflateSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  export function inflateSync(data: Uint8Array, options?: { maxOutputLength?: number }): Uint8Array;
}
declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): Record<string, unknown>[];
      get(...params: unknown[]): Record<string, unknown> | undefined;
      run(...params: unknown[]): { changes: number; lastInsertRowid: number };
    };
  }
}
declare module 'node:http' {
  type IncomingMessage = AsyncIterable<Uint8Array> & {
    url?: string;
    method?: string;
    headers: Record<string, string | string[] | undefined>;
  };
  type ServerResponse = {
    writeHead(status: number, headers: Record<string, string>): void;
    end(body: Uint8Array | string): void;
  };
  export function createServer(handler: (incoming: IncomingMessage, outgoing: ServerResponse) => void): {
    listen(port: number, hostname: string, listening?: () => void): void;
    address(): { port: number } | string | null;
  };
}
declare const process: {
  argv: string[];
  execPath: string;
  env: Record<string, string | undefined>;
  exitCode?: number;
  exit(code?: number): never;
};
