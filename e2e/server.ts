import { createServer } from 'node:http';
import type { ExamId } from '../src/shared/types';
import { createD1 } from './d1';

const ports: Record<ExamId, number> = { fe: 8781, ap: 8782, jstqb: 8783 };
const exam = process.argv[2] as ExamId;
if (!(exam in ports)) throw new Error('試験 ID を指定してください');
// 日程の境界を確かめるテスト専用の指定。本番の Worker は時刻を外から変える手段を持たない。
const fixedNow = process.env.E2E_FIXED_NOW ? new Date(process.env.E2E_FIXED_NOW) : undefined;
if (fixedNow && Number.isNaN(fixedNow.getTime())) throw new Error('E2E_FIXED_NOW の形式が不正です');
// 0 を渡すと空いているポートを OS が選ぶ。時刻ごとに別のサーバーを立ててもポートが衝突しない。
const port = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : ports[exam];
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('E2E_PORT の値が不正です');
type Env = { DB: D1Database; TOKEN_SHA256: string; EXAM: string };
const worker = (await import(`../dist/${exam}/worker.js`)) as {
  default: { fetch: (request: Request, env: Env) => Promise<Response> };
  handleRequest: (request: Request, env: Env, now: Date) => Promise<Response>;
};
const env: Env = {
  DB: createD1(),
  TOKEN_SHA256: [
    ...new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode('e2e-test-token-0123456789abcdef0123456789'),
      ),
    ),
  ]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(''),
  EXAM: exam,
};
const server = createServer(async (incoming, outgoing) => {
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const request = new Request(`http://127.0.0.1:${listeningPort()}${incoming.url ?? '/'}`, {
      method: incoming.method,
      headers: incoming.headers as HeadersInit,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const response = fixedNow
      ? await worker.handleRequest(request, env, fixedNow)
      : await worker.default.fetch(request, env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    outgoing.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    outgoing.end('テストサーバー処理に失敗しました');
  }
});
function listeningPort(): number {
  const address = server.address();
  return typeof address === 'object' && address ? address.port : port;
}
server.listen(port, '127.0.0.1', () => console.log(`E2E サーバー起動: ${exam} ポート ${listeningPort()}`));
