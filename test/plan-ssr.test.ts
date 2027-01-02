import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildWorker, loadAssets, type BuildAssets, type ExamContent } from '../scripts/build-worker';
import { exams, loadExam } from '../scripts/content';
import { renderPlanOgCard } from '../scripts/og-card';
import { FORBIDDEN_LEGAL_WORDS, FORBIDDEN_LINK_SUBSTRINGS, PLAN_OG_IMAGE } from '../src/shared/seo';
import type { ExamId } from '../src/shared/types';

type Env = { DB: D1Database; TOKEN_SHA256: string };
type Worker = {
  default: { fetch: (request: Request, env: Env, context?: unknown) => Promise<Response> };
  handleRequest: (request: Request, env: Env, now?: Date) => Promise<Response>;
};

// /plan が D1 に触れたら必ず失敗させる（G2）。
const env: Env = {
  DB: new Proxy({} as D1Database, {
    get: (_, key) => {
      throw new Error(`合格プランナーが D1 を参照しました: ${String(key)}`);
    },
  }),
  TOKEN_SHA256: '',
};
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const planPaths = ['/plan', '/plan/', '/plan.js', '/plan-og-card.png'];
const at = (text: string): Date => new Date(`${text}+09:00`);
const NOW = at('2027-01-10T12:00:00');
const workers = new Map<ExamId, Worker & { code: string }>();
let assets: BuildAssets;

async function load(content: ExamContent): Promise<Worker & { code: string }> {
  const { code } = await buildWorker(content, assets);
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  const worker = (await import(/* @vite-ignore */ url)) as Worker;
  return { ...worker, code: new TextDecoder().decode(code) };
}
const worker = (exam: ExamId = 'ap'): Worker & { code: string } => workers.get(exam)!;
const call = (path: string, init?: RequestInit, now = NOW, exam: ExamId = 'ap'): Promise<Response> =>
  worker(exam).handleRequest(new Request(`https://study.example${path}`, init), env, now);
const page = async (now: Date, path = '/plan'): Promise<string> => (await call(path, undefined, now)).text();
const meta = (html: string, name: string): string =>
  new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`).exec(html)?.[1] ?? '';

beforeAll(async () => {
  assets = await loadAssets();
  for (const exam of exams) workers.set(exam, await load(await loadExam(exam)));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('/plan の配信', () => {
  it('D1 を使わずに 200・304・308・405 を返し、CSP を緩めない', async () => {
    const response = await call('/plan');
    const html = await response.text();
    const etag = response.headers.get('ETag')!;
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('public, no-cache');
    expect(response.headers.get('Content-Security-Policy')).toBe(csp);
    expect(etag).toMatch(/^"[0-9a-f]{16}-plan-2027-01-10-before"$/);
    for (const header of [etag, `W/${etag}`, '*']) {
      const cached = await call('/plan', { headers: { 'If-None-Match': header } });
      expect([cached.status, await cached.text()]).toEqual([304, '']);
    }
    const head = await call('/plan', { method: 'HEAD' });
    expect([head.status, head.headers.get('ETag'), await head.text()]).toEqual([200, etag, '']);
    for (const method of ['GET', 'HEAD']) {
      const moved = await call('/plan/?exam=a', { method });
      expect([moved.status, moved.headers.get('Location')]).toEqual([308, '/plan']);
    }
    for (const path of ['/plan', '/plan.js', '/plan-og-card.png'])
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const rejected = await call(path, { method });
        expect([rejected.status, rejected.headers.get('Allow')], path).toEqual([405, 'GET, HEAD']);
      }
    for (const path of ['/plan//', '/plan/x', '/Plan', '/plans', '/plan.js/', '/plan-og-card.png/'])
      expect((await call(path)).status, path).toBe(404);
    expect(html).not.toMatch(/<style|<[^>]*\s(?:style|on[a-z]+)=/);
    expect([...html.matchAll(/<script[^>]*>/g)].map(([tag]) => tag)).toEqual([
      '<script type="application/ld+json">',
      '<script type="module" src="/plan.js">',
    ]);
    expect(html.match(/<h1/g)).toHaveLength(1);
  });
  it('スクリプトと画像を同じ Origin から配信する', async () => {
    const js = await call('/plan.js');
    expect([js.status, js.headers.get('Content-Type'), js.headers.get('Cache-Control')]).toEqual([
      200,
      'text/javascript; charset=utf-8',
      'public, no-cache',
    ]);
    expect(js.headers.get('ETag')).toMatch(/^"[0-9a-f]{16}-plan-js"$/);
    const card = await call(PLAN_OG_IMAGE.path);
    expect([card.status, card.headers.get('Content-Type'), card.headers.get('Cache-Control')]).toEqual([
      200,
      'image/png',
      'public, max-age=3600',
    ]);
    const { config } = await loadExam('ap');
    expect(Buffer.from(await card.arrayBuffer()).equals(Buffer.from(renderPlanOgCard(config)))).toBe(true);
  });
  it('メタ情報と構造化データが、専用の画像と無料の Web アプリを示す', async () => {
    const html = await page(NOW);
    const { config } = await loadExam('ap');
    const url = `${config.publicUrl}/plan`;
    expect(html).toContain(`<link rel="canonical" href="${url}"`);
    expect(meta(html, 'og:type')).toBe('website');
    expect(meta(html, 'og:url')).toBe(url);
    expect(meta(html, 'twitter:card')).toBe('summary_large_image');
    for (const name of ['og:image', 'twitter:image'])
      expect(meta(html, name)).toBe(`${config.publicUrl}/plan-og-card.png`);
    for (const name of ['og:image:alt', 'twitter:image:alt'])
      expect(meta(html, name)).toBe(PLAN_OG_IMAGE.alt);
    const data = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)![1]) as {
      '@graph': Record<string, unknown>[];
    };
    expect(data['@graph'][1]).toMatchObject({
      '@type': 'WebApplication',
      url,
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'JPY' },
    });
    // ほかのページは従来の種類と画像のままにする。
    const guide = await page(NOW, '/guide');
    expect(meta(guide, 'og:type')).toBe('article');
    expect(meta(guide, 'og:image')).toBe(`${config.publicUrl}/og-card.png`);
  });
  it('クエリは本文にも ETag にも影響せず、値を HTML に反射しない', async () => {
    const base = await call('/plan');
    const html = await base.text();
    for (const query of [
      '?weak=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&exam=a',
      '?now=2030-01-01&E2E_FIXED_NOW=2030-01-01T00:00:00Z',
      '?utm_source=x&date=2027-02-30',
    ]) {
      const response = await call(`/plan${query}`, {
        headers: { Date: 'Tue, 01 Jan 2030 00:00:00 GMT', 'X-Now': '2030-01-01' },
      });
      expect(response.headers.get('ETag')).toBe(base.headers.get('ETag'));
      expect(await response.text()).toBe(html);
    }
  });
});

describe('時刻', () => {
  it('日付の変わり目と申込の開始・締切で /plan と /guide の版と内容が変わる', async () => {
    for (const path of ['/plan', '/guide']) {
      const versions = new Map<string, string>();
      for (const [now, version] of [
        ['2027-01-27T09:59:59', '2027-01-27-before'],
        ['2027-01-27T10:00:00', '2027-01-27-open'],
        ['2027-02-16T17:00:00', '2027-02-16-closed'],
        ['2027-02-19T23:59:59', '2027-02-19-closed'],
        ['2027-02-20T00:00:00', '2027-02-20-closed'],
        ['2027-03-16T00:00:00', '2027-03-16-closed'],
      ]) {
        const response = await call(path, undefined, at(now));
        expect(response.headers.get('ETag'), now).toMatch(new RegExp(`-${path.slice(1)}-${version}"$`));
        versions.set(await response.text(), version);
        // 前の版の ETag では 304 にならない。
        const old = `"${response.headers.get('ETag')!.slice(1, 17)}-${path.slice(1)}-2027-01-26-before"`;
        expect((await call(path, { headers: { 'If-None-Match': old } }, at(now))).status).toBe(200);
      }
      expect(versions.size).toBe(6);
    }
  });
  it('Workers が渡す第 3 引数（ExecutionContext）を時刻と取り違えない', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: at('2027-02-10T09:00:00') });
    for (const context of [undefined, { waitUntil: () => undefined }, new Date('2030-01-01')]) {
      const response = await worker().default.fetch(
        new Request('https://study.example/plan'),
        { ...env, E2E_FIXED_NOW: '2030-01-01T00:00:00Z' } as Env,
        context,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('ETag')).toMatch(/-plan-2027-02-10-open"$/);
    }
    expect(worker().default.fetch).toHaveLength(2);
    expect(worker().code).not.toContain('E2E_FIXED_NOW');
  });
  it('試験期間の終了後も壊れた数値を出さず、復習と IPA の日程へ案内する', async () => {
    const html = await page(at('2027-03-16T00:00:00'));
    expect(html).toContain('2026年度後期の CBT 方式の試験期間は終了しました');
    expect(html).toContain('これからの進め方');
    expect(html).toContain('href="https://fe-study.ykanekoo.workers.dev/"');
    for (const now of ['2026-12-20', '2027-02-19', '2027-02-20', '2027-03-15', '2027-03-28', '2030-01-01'])
      expect(await page(at(`${now}T12:00:00`)), now).not.toMatch(/NaN|Infinity|undefined|-\d+(?:日|問|時間)/);
  });
});

describe('表示する文言', () => {
  it('どの状態にも禁止語がなく、リンク名がナビの項目名と衝突しない', async () => {
    for (const now of ['2027-01-10', '2027-01-27', '2027-02-10', '2027-02-25', '2027-03-10', '2027-03-20'])
      for (const path of ['/plan', '/guide']) {
        const html = await page(at(`${now}T12:00:00`), path);
        for (const word of [...FORBIDDEN_LEGAL_WORDS, '配点', '国家資格921問'])
          expect(html, `${now} ${path} ${word}`).not.toContain(word);
      }
    for (const word of FORBIDDEN_LEGAL_WORDS) expect(PLAN_OG_IMAGE.alt).not.toContain(word);
    // アプリ（SPA）の中に置くリンク名だけが対象。
    for (const name of ['合格プランナー', '合格プランナーに戻る', '別の10問を解く'])
      for (const word of FORBIDDEN_LINK_SUBSTRINGS) expect(name).not.toContain(word);
  });
  it('JavaScript が動くまで入力欄を無効にし、既定の計画と免責を最初から載せる', async () => {
    const html = await page(NOW);
    expect(html).toMatch(/<fieldset id="plan-fields"[^>]* disabled>/);
    expect(html).toContain('<noscript>');
    for (const text of [
      '40日',
      '64日',
      'やらないこと',
      'IPA とは無関係の独立したプロジェクト',
      'href="/#practice?section=AB&amp;count=10&amp;src=plan"',
    ])
      expect(html).toContain(text);
  });
});

describe('ほかの試験と欠けたデータ', () => {
  it.each(['fe', 'jstqb'] as const)('%s では全経路が 404 で、導線も処理も含まない', async (exam) => {
    for (const path of planPaths)
      for (const init of [undefined, { method: 'HEAD' }, { headers: { 'If-None-Match': '*' } }]) {
        const response = await call(path, init, NOW, exam);
        expect(response.status, path).toBe(404);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
    for (const path of ['/', '/guide', '/llms.txt', '/sitemap.xml', '/manifest.webmanifest'])
      expect(await (await call(path, undefined, NOW, exam)).text(), path).not.toMatch(/プランナー|\/plan/);
    const guide = await call('/guide', undefined, NOW, exam);
    expect(guide.headers.get('ETag')).toMatch(/^"[0-9a-f]{16}-guide"$/);
    expect(await guide.text()).toBe(
      await (await call('/guide', undefined, at('2027-03-20T12:00:00'), exam)).text(),
    );
    // 差分の表示が巨大にならないよう、有無だけを比べる。
    for (const text of ['やらないこと', 'id="plan-form"', '__PLAN'])
      expect(worker(exam).code.includes(text), text).toBe(false);
  });
  it('応用情報の llms.txt とサイトマップに 1 回だけ載せる', async () => {
    const llms = await (await call('/llms.txt')).text();
    expect(llms.match(/- \[合格プランナー\]\([^)]*\/plan\): /g)).toHaveLength(1);
    expect((await (await call('/sitemap.xml')).text()).match(/\/plan<\/loc>/g)).toHaveLength(1);
  });
  it('問題が 0 問でも、分野が欠けていても、起動して /plan を返す', async () => {
    const content = await loadExam('ap');
    for (const broken of [
      { ...content, questions: [] },
      {
        ...content,
        questions: content.questions.filter(({ topic }) => topic.startsWith('ap-M01')),
        syllabus: { ...content.syllabus, tree: content.syllabus.tree.slice(0, 1) },
      },
    ]) {
      const site = await load(broken);
      for (const path of ['/plan', '/', '/plan.js']) {
        const response = await site.handleRequest(new Request(`https://study.example${path}`), env, NOW);
        expect(response.status, path).toBe(200);
        if (path === '/plan') expect(await response.text()).not.toMatch(/NaN|Infinity|undefined/);
      }
    }
  });
});
