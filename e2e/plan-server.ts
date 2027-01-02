import { spawn } from 'node:child_process';
import type { ExamId } from '../src/shared/types';

export type FixedServer = { url: string; stop: () => Promise<void> };

/** 時刻を固定した Worker を、空いているポートで 1 つ立てる */
export async function startFixedServer(exam: ExamId, now: string): Promise<FixedServer> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'e2e/server.ts', exam], {
    env: { ...process.env, E2E_FIXED_NOW: now, E2E_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stopped = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const stop = async (): Promise<void> => {
    child.kill();
    await stopped;
  };
  const port = await new Promise<string>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`E2E サーバーが起動前に終了しました（${code}）`)));
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += new TextDecoder().decode(chunk);
      const match = /ポート (\d+)\n/.exec(output);
      if (match) resolve(match[1]);
    });
  });
  return { url: `http://127.0.0.1:${port}`, stop };
}
