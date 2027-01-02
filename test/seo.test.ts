import type { Plugin } from 'esbuild';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildWorker, loadAssets, renderIndexHtml, type BuildAssets } from '../scripts/build-worker';
import { exams, loadExam } from '../scripts/content';
import {
  FORBIDDEN_LEGAL_WORDS,
  FORBIDDEN_LINK_SUBSTRINGS,
  OG_IMAGE,
  buildHomeJsonLd,
  defaultDisclaimer,
  escapeHtml,
  matchesIfNoneMatch,
  renderHomeBootFallback,
  renderLegalFooter,
  renderNotFoundHtml,
  renderSitemapXml,
  safeJsonLd,
  siteOrigin,
  truncateText,
  validateExamConfigs,
} from '../src/shared/seo';
import { topicMap } from '../src/shared/content';
import type { ExamConfig, ExamId } from '../src/shared/types';

type Env = { DB: D1Database; TOKEN_SHA256: string };
type Fetch = (request: Request, env: Env) => Promise<Response>;
type Built = Awaited<ReturnType<typeof loadExam>> & { fetch: Fetch; buildHash: string };

const env: Env = { DB: {} as D1Database, TOKEN_SHA256: '' };
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const revalidated = [
  '/',
  '/guide',
  '/app.js',
  '/app.css',
  '/manifest.webmanifest',
  '/sources.md',
  '/api/content',
] as const;
const staticMeta = ['/robots.txt', '/sitemap.xml', '/llms.txt', '/icon.svg', OG_IMAGE.path] as const;
const unknownPaths = [
  '/no-such-page',
  '/wp-admin',
  '/api',
  '/robots.txt/',
  '/q/',
  '/q/nonexistent',
  '/q/nonexistent/',
  '/q/%E0%A4%A',
  '/topics/',
  '/topics/nonexistent',
  '/constructor',
  '/__proto__',
];
const built = new Map<ExamId, Built>();
let assets: BuildAssets;

// dist/ へ書き出さず、配信されるバンドルそのものを読み込んで検証する。
async function load(code: Uint8Array): Promise<Fetch> {
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return ((await import(/* @vite-ignore */ url)) as { default: { fetch: Fetch } }).default.fetch;
}
function app(exam: ExamId): Built {
  const value = built.get(exam);
  if (!value) throw new Error(`${exam} のビルド結果がありません`);
  return value;
}
function call(exam: ExamId, path: string, init?: RequestInit, origin = 'https://study.example') {
  return app(exam).fetch(new Request(`${origin}${path}`, init), env);
}
const attribute = (html: string, pattern: RegExp): string | undefined => pattern.exec(html)?.[1];
const linkTexts = (html: string): string[] =>
  [...html.matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map((match) => match[1]);

beforeAll(async () => {
  assets = await loadAssets();
  for (const exam of exams) {
    const content = await loadExam(exam);
    const { code, buildHash } = await buildWorker(content, assets);
    built.set(exam, { ...content, buildHash, fetch: await load(code) });
  }
});

describe.each(exams)('%s の公開ページ', (exam) => {
  it('head のメタ情報と JSON-LD を publicUrl から生成する', async () => {
    const { config } = app(exam);
    const html = await (await call(exam, '/')).text();
    expect(attribute(html, /<title>([^<]*)<\/title>/)).toBe(config.appTitle);
    const description = attribute(html, /<meta name="description" content="([^"]*)"/) ?? '';
    expect(description).toBe(escapeHtml(config.seoDescription));
    expect([...description].length).toBeGreaterThanOrEqual(60);
    expect(attribute(html, /<link rel="canonical" href="([^"]*)"/)).toBe(`${config.publicUrl}/`);
    expect(attribute(html, /property="og:url" content="([^"]*)"/)).toBe(`${config.publicUrl}/`);
    expect(attribute(html, /property="og:title" content="([^"]*)"/)).toBe(config.ogTitle);
    expect(attribute(html, /name="twitter:card" content="([^"]*)"/)).toBe('summary_large_image');
    expect(html).toContain('<link rel="icon" href="/icon.svg" type="image/svg+xml" />');
    expect(html).not.toMatch(/__[A-Z_]+__/);
    const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(JSON.parse(scripts[0][1])).toEqual(
      JSON.parse(JSON.stringify(buildHomeJsonLd(config, config.publicUrl))),
    );
    expect(JSON.parse(scripts[0][1])).toMatchObject({
      '@type': 'WebApplication',
      url: `${config.publicUrl}/`,
    });
    expect(html).not.toContain('FAQPage');
  });
  it('起動前の HTML に E2E の起動判定と衝突する要素を含めない', async () => {
    const html = await (await call(exam, '/')).text();
    const initial = html.slice(html.indexOf('<div id="app"'), html.indexOf('<script type="module"'));
    expect(initial).toContain('class="shell boot-fallback"');
    expect(initial).toContain(`${app(exam).questions.filter((q) => q.status === 'verified').length}問`);
    expect(initial).not.toMatch(/<h1|<nav|role="status"|class="(?:card|source)"/);
    expect([...initial.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((match) => match.slice(1))).toEqual(
      app(exam).syllabus.tree.map((node) => [`href="/topics/${node.id}"`, escapeHtml(node.title)]),
    );
  });
  it('インラインの style と実行可能な script を出力しない', async () => {
    for (const path of ['/', '/no-such-page']) {
      const html = await (await call(exam, path)).text();
      expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/);
      for (const [, attributes] of html.matchAll(/<script([^>]*)>/g))
        expect(attributes).toMatch(/src="\/app\.js"|type="application\/ld\+json"/);
    }
  });
  it('試験情報・トップ HTML・フッターに禁止語がなく、免責と権利表記がある', async () => {
    const { config } = app(exam);
    const footer = renderLegalFooter(config);
    const llms = await (await call(exam, '/llms.txt')).text();
    // 分野名と問題文は試験の内容そのものなので、自作の説明文だけを検査する。
    const listStart = llms.indexOf('\n## 収録分野\n');
    expect(listStart).toBeGreaterThan(0);
    const texts = {
      exam: JSON.stringify(config),
      html: await (await call(exam, '/')).text(),
      footer,
      llms: llms.slice(0, listStart),
      sources: await (await call(exam, '/sources.md')).text(),
    };
    for (const [name, text] of Object.entries(texts))
      for (const word of FORBIDDEN_LEGAL_WORDS) expect(text, `${name}: ${word}`).not.toContain(word);
    expect(texts.llms).toContain(config.disclaimer);
    expect(texts.llms).toContain(`\n${config.copyrightNotice}\n`);
    expect(texts.sources).toContain('無関係の独立したプロジェクトである');
    expect(texts.sources).not.toContain('ユーザーの要望');
    expect(config.disclaimer).toContain('無関係の独立したプロジェクトです');
    expect(config.disclaimer).toContain('転載は行っていません');
    expect(footer).toContain(config.disclaimer);
    expect(footer).toContain(config.copyrightNotice);
    expect(config.copyrightNotice).toContain(exam === 'jstqb' ? 'ISTQB®' : 'IPA');
    expect(config.notes.length).toBeGreaterThan(0);
  });
  it('フッターと 404 のリンク名がナビの項目名と衝突しない', () => {
    const { config } = app(exam);
    expect(linkTexts(renderLegalFooter(config))).toEqual(config.siblings?.map((sibling) => sibling.name));
    expect(config.siblings?.map((sibling) => sibling.exam).sort()).toEqual(
      exams.filter((id) => id !== exam).sort(),
    );
    for (const text of linkTexts(renderNotFoundHtml(config)))
      for (const word of FORBIDDEN_LINK_SUBSTRINGS) expect(text).not.toContain(word);
  });
  it('robots・sitemap・llms を返し、どのホストで呼んでも publicUrl を使う', async () => {
    const { config, syllabus, questions } = app(exam);
    const verified = questions.filter((question) => question.status === 'verified');
    const urls = [
      `${config.publicUrl}/`,
      `${config.publicUrl}/guide`,
      ...(exam === 'ap' ? [`${config.publicUrl}/plan`] : []),
      ...[...topicMap(syllabus).keys()].map((id) => `${config.publicUrl}/topics/${id}`),
      ...verified.map((question) => `${config.publicUrl}/q/${question.id}`),
    ];
    for (const origin of [
      'https://study.example',
      'http://study.example',
      config.publicUrl.replace('https://', 'https://preview.'),
      config.publicUrl,
    ]) {
      const robots = await call(exam, '/robots.txt', undefined, origin);
      expect(robots.status).toBe(200);
      expect(robots.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(await robots.text()).toBe(
        `User-agent: *\nAllow: /\nAllow: /api/content\nDisallow: /api/\n\nSitemap: ${config.publicUrl}/sitemap.xml\n`,
      );
      const sitemap = await call(exam, '/sitemap.xml', undefined, origin);
      expect(sitemap.headers.get('Content-Type')).toBe('application/xml; charset=utf-8');
      const xml = await sitemap.text();
      expect(xml).toMatch(
        /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps/,
      );
      expect([...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1])).toEqual(urls);
      expect(xml).not.toContain('<lastmod>');
      const llms = await (await call(exam, '/llms.txt', undefined, origin)).text();
      expect(llms).toMatch(new RegExp(`^# ${config.appTitle}\n\n> `));
      for (const url of urls) expect(llms).toContain(`](${url})`);
      const html = await (await call(exam, '/', undefined, origin)).text();
      expect(attribute(html, /<link rel="canonical" href="([^"]*)"/)).toBe(`${config.publicUrl}/`);
    }
  });
  it('manifest とアイコンを返す', async () => {
    const { config } = app(exam);
    const manifest = (await (await call(exam, '/manifest.webmanifest')).json()) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      id: '/',
      lang: 'ja',
      name: config.appTitle,
      description: config.seoDescription,
      icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
    });
    const icon = await call(exam, '/icon.svg');
    expect(icon.headers.get('Content-Type')).toBe('image/svg+xml; charset=utf-8');
    const svg = await icon.text();
    expect(svg).toContain(`fill="${config.themeColor}"`);
    expect(svg).toContain(`>${{ fe: 'FE', ap: 'AP', jstqb: 'FL' }[exam]}</text>`);
    expect(svg).not.toMatch(/<script|<image|href=/);
  });
  it('本番ホストの平文 HTTP だけを HTTPS へ転送する', async () => {
    const { config } = app(exam);
    const http = config.publicUrl.replace('https:', 'http:');
    for (const [path, method] of [
      ['/q/fe-a-0001?x=1', 'GET'],
      ['/api/progress', 'GET'],
      ['/api/attempts', 'POST'],
    ]) {
      const response = await call(exam, path, { method }, http);
      expect(response.status).toBe(301);
      expect(response.headers.get('Location')).toBe(`${config.publicUrl}${path}`);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Security-Policy')).toBe(csp);
    }
    for (const origin of ['http://127.0.0.1:8781', 'http://localhost:8787', 'http://study.example']) {
      const response = await call(exam, '/', undefined, origin);
      expect(response.status).toBe(200);
      expect(response.headers.get('Strict-Transport-Security')).toBeNull();
    }
    for (const path of ['/', '/index.html', '/favicon.ico', '/no-such-page', '/api/health', '/api/progress'])
      expect(
        (await call(exam, path, undefined, config.publicUrl)).headers.get('Strict-Transport-Security'),
      ).toBe('max-age=31536000');
  });
});

describe('ルーティングとキャッシュ', () => {
  it.each(unknownPaths)('未知のパス %s は If-None-Match: * でも 404 を返す', async (path) => {
    for (const headers of [undefined, { 'If-None-Match': '*' }]) {
      const response = await call('fe', path, { headers });
      expect(response.status).toBe(404);
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('ETag')).toBeNull();
      expect(await response.text()).toContain('<meta name="robots" content="noindex" />');
    }
    const head = await call('fe', path, { method: 'HEAD' });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe('');
  });
  it('転送・空応答・許可しないメソッドを区別する', async () => {
    const index = await call('fe', '/index.html');
    expect([index.status, index.headers.get('Location')]).toEqual([301, '/']);
    expect(index.headers.get('Cache-Control')).toBe('public, max-age=3600');
    const favicon = await call('fe', '/favicon.ico');
    expect([favicon.status, await favicon.text()]).toEqual([204, '']);
    expect(favicon.headers.get('Cache-Control')).toBe('public, max-age=86400');
    const post = await call('fe', '/', { method: 'POST' });
    expect([post.status, post.headers.get('Allow')]).toEqual([405, 'GET, HEAD']);
    expect(post.headers.get('Cache-Control')).toBe('no-store');
    expect(await post.json()).toEqual({ error: 'メソッドが許可されていません' });
  });
  it.each([
    ...revalidated.map((path) => [path, 'public, no-cache']),
    ...staticMeta.map((path) => [path, 'public, max-age=3600']),
  ])('%s は %s と ETag を返し、一致すれば 304 にする', async (path, cacheControl) => {
    const response = await call('fe', path);
    const etag = response.headers.get('ETag') ?? '';
    expect(response.status).toBe(200);
    expect((await response.text()).length).toBeGreaterThan(0);
    expect(response.headers.get('Cache-Control')).toBe(cacheControl);
    expect(etag).toMatch(new RegExp(`^"${app('fe').buildHash}-[a-z-]+"$`));
    for (const header of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
      const cached = await call('fe', path, { headers: { 'If-None-Match': header } });
      expect(cached.status, header).toBe(304);
      expect(await cached.text()).toBe('');
      expect(cached.headers.get('ETag')).toBe(etag);
      expect(cached.headers.get('Cache-Control')).toBe(cacheControl);
    }
    expect((await call('fe', path, { headers: { 'If-None-Match': '"other"' } })).status).toBe(200);
    const head = await call('fe', path, { method: 'HEAD' });
    expect([head.status, head.headers.get('ETag'), await head.text()]).toEqual([200, etag, '']);
  });
  it('資源ごとに異なる ETag を使う', async () => {
    const tags = await Promise.all(
      [...revalidated, ...staticMeta].map(async (path) => (await call('fe', path)).headers.get('ETag')),
    );
    expect(new Set(tags).size).toBe(tags.length);
  });
  it('生データの索引化だけを抑止する', async () => {
    for (const path of ['/api/content', '/sources.md'])
      expect((await call('fe', path)).headers.get('X-Robots-Tag')).toBe('noindex');
    for (const path of ['/', '/robots.txt', '/sitemap.xml'])
      expect((await call('fe', path)).headers.get('X-Robots-Tag')).toBeNull();
  });
  it('すべての応答に緩和していないセキュリティヘッダを付ける', async () => {
    for (const path of [
      ...revalidated,
      ...staticMeta,
      '/index.html',
      '/favicon.ico',
      '/no-such-page',
      '/api/health',
      '/api/progress',
    ])
      for (const method of ['GET', 'HEAD', 'POST']) {
        const { headers } = await call('fe', path, { method });
        expect(headers.get('Content-Security-Policy'), `${method} ${path}`).toBe(csp);
        expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
        expect(headers.get('Referrer-Policy')).toBe('no-referrer');
      }
  });
  it('304 と HEAD では本文を生成しない', async () => {
    const { config, syllabus } = app('fe');
    vi.stubGlobal('__CONTENT__', { exam: config, syllabus, questions: [] });
    const { publicCached } = await import('../src/worker/index');
    const body = vi.fn(() => '本文');
    const respond = (init?: RequestInit): Response => {
      const request = new Request('https://study.example/page', init);
      return publicCached(request, new URL(request.url), body, 'text/plain; charset=utf-8', 'page');
    };
    // ビルド定義がない実行でも既定のハッシュで動く。
    expect(respond({ headers: { 'If-None-Match': '"dev-page"' } }).status).toBe(304);
    expect(respond({ method: 'HEAD' }).status).toBe(200);
    expect(body).not.toHaveBeenCalled();
    expect(await respond().text()).toBe('本文');
    expect(body).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

describe('ビルドハッシュ', () => {
  const edit = (file: RegExp, from: string, to: string): Plugin => ({
    name: 'edit-source',
    setup(build) {
      build.onLoad({ filter: file }, async ({ path }) => {
        const { readFile } = await import('node:fs/promises');
        const source = await readFile(path, 'utf8');
        if (!source.includes(from)) throw new Error(`置換対象がありません: ${from}`);
        return { contents: source.replace(from, to), loader: 'ts' };
      });
    },
  });
  it('同じ入力からは同じハッシュと同じバイト列を作る', async () => {
    const first = await buildWorker(await loadExam('jstqb'), await loadAssets());
    const second = await buildWorker(await loadExam('jstqb'), await loadAssets());
    expect(first.buildHash).toMatch(/^[0-9a-f]{16}$/);
    expect(first.buildHash).toBe(app('jstqb').buildHash);
    expect(Buffer.from(first.code).equals(Buffer.from(second.code))).toBe(true);
  });
  it.each([
    ['SEO テンプレート', /shared[\\/]seo\.ts$/, 'トップへ戻る', 'トップに戻る'],
    ['Worker', /worker[\\/]index\.ts$/, 'サーバー処理に失敗しました', 'サーバー処理に失敗'],
    ['公開ページ', /worker[\\/]ssr\.ts$/, '正解と解説を見る', '正解と解説を開く'],
  ])('%s の文言だけを変えても ETag が変わる', async (_, file, from, to) => {
    const changed = await buildWorker(await loadExam('fe'), assets, [edit(file, from, to)]);
    expect(changed.buildHash).not.toBe(app('fe').buildHash);
    const fetch = await load(changed.code);
    const before = (await call('fe', '/')).headers.get('ETag') ?? '';
    const response = await fetch(
      new Request('https://study.example/', { headers: { 'If-None-Match': before } }),
      env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe(`"${changed.buildHash}-html"`);
  });
  it('画面・問題・試験情報の変更でもハッシュが変わる', async () => {
    const content = await loadExam('fe');
    const hashes = [
      app('fe').buildHash,
      (await buildWorker(content, { ...assets, appCss: `${assets.appCss}\n.x{}` })).buildHash,
      (
        await buildWorker(
          {
            ...content,
            questions: content.questions.map((q, i) => (i ? q : { ...q, explanation: `${q.explanation}。` })),
          },
          assets,
        )
      ).buildHash,
      (await buildWorker({ ...content, config: { ...content.config, themeColor: '#123456' } }, assets))
        .buildHash,
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
  });
  it('draft の問題を配信物に含めない', async () => {
    const content = await loadExam('fe');
    const draft = { ...content.questions[0], id: 'fe-draft-only', status: 'draft' as const };
    const { code } = await buildWorker({ ...content, questions: [draft, content.questions[1]] }, assets);
    const text = new TextDecoder().decode(code);
    expect(text).not.toContain('fe-draft-only');
    expect(text).toContain(content.questions[1].id);
  });
});

describe('試験設定の検証', () => {
  const configs = (): Record<ExamId, ExamConfig> =>
    structuredClone({ fe: app('fe').config, ap: app('ap').config, jstqb: app('jstqb').config });
  it('現在の 3 試験はすべて妥当', () => {
    expect(validateExamConfigs(configs())).toEqual([]);
  });
  it.each([
    'http://fe-study.example',
    'https://fe-study.example/',
    'https://fe-study.example/path',
    'https://fe-study.example?x=1',
    'https://fe-study.example#x',
    'https://user@localhost',
    'fe-study.example',
    '',
  ])('不正な publicUrl「%s」を拒否する', (publicUrl) => {
    expect(() => siteOrigin({ exam: 'fe', publicUrl })).toThrow('publicUrl');
    const value = configs();
    value.fe.publicUrl = publicUrl;
    expect(validateExamConfigs(value).some((message) => message.startsWith('fe: publicUrl'))).toBe(true);
  });
  it('publicUrl の欠落と重複を拒否する', () => {
    const missing = configs();
    delete (missing.fe as Partial<ExamConfig>).publicUrl;
    expect(validateExamConfigs(missing)).toContain('fe: publicUrl の形式が不正です');
    const duplicated = configs();
    duplicated.ap.publicUrl = duplicated.fe.publicUrl;
    expect(validateExamConfigs(duplicated).join('\n')).toContain('ap: publicUrl が fe と重複しています');
  });
  it.each(FORBIDDEN_LINK_SUBSTRINGS)('姉妹アプリ名の「%s」を拒否する', (word) => {
    const value = configs();
    value.fe.siblings![0].name = `応用情報 ${word}`;
    expect(validateExamConfigs(value)).toContain(
      `fe: siblings[ap].name にナビと衝突する語「${word}」が含まれます`,
    );
  });
  it('姉妹アプリの自己参照・重複・URL 不一致・空の名前・未知の試験を拒否する', () => {
    const value = configs();
    value.fe.siblings = [
      { exam: 'fe', name: 'FE', url: `${value.fe.publicUrl}/` },
      { exam: 'ap', name: ' ', url: value.ap.publicUrl },
      { exam: 'ap', name: 'AP', url: `${value.ap.publicUrl}/` },
    ];
    expect(validateExamConfigs(value)).toEqual([
      'fe: siblings に自試験が含まれています',
      `fe: siblings[ap].url が ${value.ap.publicUrl}/ と一致しません`,
      'fe: siblings[ap].name が空です',
      'fe: siblings に ap が重複しています',
    ]);
    const rest: Partial<Record<ExamId, ExamConfig>> = configs();
    delete rest.jstqb;
    expect(validateExamConfigs(rest)).toContain('fe: siblings の対象試験 jstqb が存在しません');
  });
  it.each(['ogTitle', 'seoDescription', 'disclaimer', 'copyrightNotice'] as const)(
    '%s の空文字と禁止語を拒否する',
    (field) => {
      for (const word of FORBIDDEN_LEGAL_WORDS) {
        const value = configs();
        value.jstqb[field] = `これは${word}の教材です`;
        expect(validateExamConfigs(value)).toEqual([`jstqb: ${field} に禁止語「${word}」が含まれます`]);
      }
      const empty = configs();
      empty.jstqb[field] = ' ';
      expect(validateExamConfigs(empty)).toEqual([`jstqb: ${field} が空です`]);
    },
  );
});

describe('SEO の純関数', () => {
  const attack = `</script><img src=x onerror=alert(1)>"'&$&$1\u2028\u2029__THEME__`;
  it('悪意のある設定値でもタグや属性から脱出できない', () => {
    const { config, syllabus } = app('fe');
    const hostile: ExamConfig = {
      ...config,
      appTitle: attack,
      ogTitle: attack,
      seoDescription: attack,
      disclaimer: attack,
      copyrightNotice: attack,
      siblings: [{ exam: 'ap', name: attack, url: `https://x.example/"${attack}` }],
    };
    const tree = [{ id: '"><script>', title: attack }];
    const html = renderIndexHtml(assets.html, hostile, { ...syllabus, tree }, 1);
    const pages = [
      html,
      renderNotFoundHtml(hostile),
      renderLegalFooter(hostile),
      renderHomeBootFallback(hostile, { ...syllabus, tree }, 1, true),
    ];
    for (const page of pages) expect(page).not.toMatch(/<img|"><script>/);
    // 目印と置換記号は値のまま残り、再展開されない。
    expect(attribute(html, /<title>([\s\S]*?)<\/title>/)).toBe(escapeHtml(attack));
    const jsonLd = attribute(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/) ?? '';
    expect(jsonLd).not.toMatch(/[<>&\u2028\u2029]/);
    expect((JSON.parse(jsonLd) as { name: string }).name).toBe(attack);
  });
  it('起動前の HTML では 0 問の分野にリンクを張らない', async () => {
    const { config, syllabus, questions } = app('fe');
    const [first, second] = syllabus.tree;
    const question = questions.find((item) => topicMap(syllabus).get(item.topic)?.[0].id === first.id)!;
    const { code } = await buildWorker({ config, syllabus, questions: [question] }, assets);
    const html = await (await (await load(code))(new Request('https://study.example/'), env)).text();
    expect(html).toContain(`<li><a href="/topics/${first.id}">${escapeHtml(first.title)}</a></li>`);
    expect(html).toContain(`<li>${escapeHtml(second.title)}</li>`);
    expect(html.match(/href="\/topics\//g)).toHaveLength(1);
    // 省略時はこれまでどおり全分野にリンクを張る。
    const all = renderHomeBootFallback(config, syllabus, 1, true);
    expect(all.match(/href="\/topics\//g)).toHaveLength(syllabus.tree.length);
  });
  it('未定義の目印を含むテンプレートを拒否する', () => {
    const { config, syllabus } = app('fe');
    expect(() => renderIndexHtml('<p>__UNKNOWN__</p>', config, syllabus, 1)).toThrow('__UNKNOWN__');
  });
  it('sitemap の URL を XML としてエスケープする', () => {
    expect(renderSitemapXml('https://x.example', ['/?a=1&b=<\'">'])).toContain(
      '<loc>https://x.example/?a=1&amp;b=&lt;&apos;&quot;&gt;</loc>',
    );
  });
  it('JSON-LD の特殊文字を復元可能な形で無害化する', () => {
    expect(safeJsonLd({ value: '<!--&\u2028' })).toBe('{"value":"\\u003c!--\\u0026\\u2028"}');
  });
  it('免責文がない試験にも既定の免責を表示する', () => {
    const config = { ...app('fe').config, disclaimer: undefined };
    expect(defaultDisclaimer(config)).toContain('無関係の独立したプロジェクトです');
    for (const word of FORBIDDEN_LEGAL_WORDS) expect(defaultDisclaimer(config)).not.toContain(word);
  });
  it('空白を畳み、絵文字を壊さずに切り詰める', () => {
    expect(truncateText(' a\n\n b\t c ', 10)).toBe('a b c');
    expect(truncateText('😀😀😀😀', 3)).toBe('😀😀…');
    expect(truncateText('😀😀😀', 3)).toBe('😀😀😀');
  });
  it('If-None-Match を弱比較する', () => {
    expect(matchesIfNoneMatch(null, '"a"')).toBe(false);
    expect(matchesIfNoneMatch('', '"a"')).toBe(false);
    expect(matchesIfNoneMatch('"b", "ab"', '"a"')).toBe(false);
    expect(matchesIfNoneMatch('"b",W/"a"', '"a"')).toBe(true);
    expect(matchesIfNoneMatch(' * ', '"a"')).toBe(true);
  });
});
