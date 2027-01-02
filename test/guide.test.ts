import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildWorker, loadAssets, type BuildAssets, type ExamContent } from '../scripts/build-worker';
import { exams, loadExam, readJson } from '../scripts/content';
import { validateResources } from '../scripts/resources';
import { topicMap, topicQuestionCounts } from '../src/shared/content';
import {
  guideLabel,
  guideModeOf,
  isAllowedGuideLinkPath,
  isSafeHttpsUrl,
  isSafeOfficialUrl,
  sanitizeResourcesForBundle,
  type ExamResources,
  type ResourceItem,
} from '../src/shared/resources';
import { FORBIDDEN_LEGAL_WORDS, FORBIDDEN_LINK_SUBSTRINGS, escapeHtml } from '../src/shared/seo';
import type { ExamId } from '../src/shared/types';
import { renderGuidePage } from '../src/worker/guide';
import { ClientPage } from './client-page';

type Fetch = (request: Request, env: { DB: D1Database; TOKEN_SHA256: string }) => Promise<Response>;
type Site = Required<ExamContent> & { topicIds: Set<string> };

const env = {
  DB: new Proxy({} as D1Database, {
    get: (_, key) => {
      throw new Error(`試験ガイドが D1 を参照しました: ${String(key)}`);
    },
  }),
  TOKEN_SHA256: '',
};
const csp =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const sites = new Map<ExamId, Site>();
let assets: BuildAssets;
let matchesSchema: (value: unknown) => boolean;

const site = (exam: ExamId): Site => sites.get(exam)!;
const copy = (exam: ExamId = 'fe'): ExamResources => structuredClone(site(exam).resources);
function render(resources: ExamResources, exam: ExamId = 'fe'): string {
  const { config, syllabus, questions } = site(exam);
  return renderGuidePage(
    resources,
    { exam: config, syllabus, questions },
    config.publicUrl,
    topicMap(syllabus),
  );
}
const check = (resources: ExamResources, exam: ExamId = 'fe'): string[] =>
  validateResources(resources, exam, site(exam).topicIds);
const sanitize = (resources: ExamResources): ExamResources =>
  sanitizeResourcesForBundle(resources, site('fe').topicIds);
async function bundle(content: ExamContent): Promise<{ text: string; fetch: Fetch }> {
  const { code } = await buildWorker(content, assets);
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  const worker = (await import(/* @vite-ignore */ url)) as { default: { fetch: Fetch } };
  return { text: new TextDecoder().decode(code), fetch: worker.default.fetch };
}
const request = (fetch: Fetch, path: string, init?: RequestInit): Promise<Response> =>
  fetch(new Request(`https://study.example${path}`, init), env);
const hrefs = (html: string): string[] =>
  [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1].replaceAll('&amp;', '&'));

const item = (values: Partial<ResourceItem> = {}): ResourceItem => ({
  id: 'probe',
  category: 'book',
  title: '検査用の教材',
  provider: '検査用の提供元',
  description: '検査用の説明です。',
  isCommercial: true,
  approvalStatus: 'pending_human_approval',
  ...values,
});
const approved = (values: Partial<ResourceItem> = {}): ResourceItem =>
  item({
    approvalStatus: 'approved',
    affiliateUrl: 'https://shop.example/item?tag=approved-22',
    approvedAt: '2027-01-02',
    approvedBy: '承認者A',
    ...values,
  });
const withItem = (value: ResourceItem): ExamResources => ({ ...copy(), resources: [value] });

/** 公的資料の欄に入れてはいけない URL。成果報酬・追跡クエリ・ホストの偽装 */
const hostileUrls = [
  'https://amzn.asia/d/abcdefg',
  'https://www.amazon.co.jp/dp/B000000000/?tag=example-22',
  'https://www.amazon.co.jp/dp/B000000000/ref=nosim/example-22',
  'https://a.r10.to/hexample',
  'https://h.accesstrade.net/sp/cc?rk=example',
  'https://click.linksynergy.com/deeplink?id=example',
  'https://t.afi-b.com/visit.php?a=example',
  'https://ad.jp.ap.valuecommerce.com/servlet/referral?sid=1',
  'https://af.moshimo.com/af/c/click?a_id=1',
  'https://www.ipa.go.jp/shiken/?utm_source=x',
  'https://www.ipa.go.jp/shiken/?af=1',
  'https://www.ipa.go.jp@example.com/',
];

beforeAll(async () => {
  assets = await loadAssets();
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  matchesSchema = ajv.compile(
    await readJson<Record<string, unknown>>('content/schema/resources.schema.json'),
  ) as (value: unknown) => boolean;
  for (const exam of exams) {
    const content = await loadExam(exam);
    if (!content.resources) throw new Error(`${exam}: resources.json がありません`);
    const questions = content.questions.filter((question) => question.status === 'verified');
    const topicIds = new Set(topicQuestionCounts(questions, topicMap(content.syllabus)).keys());
    sites.set(exam, { ...content, resources: content.resources, questions, topicIds });
  }
});

describe.each(exams)('%s の試験ガイド', (exam) => {
  it('resources.json がスキーマと規則を満たし、未承認の商用枠に URL がない', () => {
    const { resources } = site(exam);
    expect(matchesSchema(resources)).toBe(true);
    expect(check(resources, exam)).toEqual([]);
    const pending = resources.resources.filter((value) => value.approvalStatus !== 'approved');
    expect(pending.length).toBeGreaterThan(0);
    for (const value of pending) expect(JSON.stringify(value)).not.toMatch(/https?:|Url"/);
    expect(resources.resources.filter((value) => value.isCommercial && !pending.includes(value))).toEqual([]);
  });
  it('配信する Worker が D1 を使わずに 200・304・308・405 を返す', async () => {
    const { config, resources } = site(exam);
    const { fetch, text } = await bundle(site(exam));
    // 応用情報は試験日程の状態を載せるため、日付と申込状態で版が変わる。
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-10T12:00:00+09:00') });
    onTestFinished(() => void vi.useRealTimers());
    const response = await request(fetch, '/guide?utm_source=x');
    const html = await response.text();
    const etag = response.headers.get('ETag') ?? '';
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('public, no-cache');
    expect(response.headers.get('Content-Security-Policy')).toBe(csp);
    expect(etag).toMatch(
      exam === 'ap' ? /^"[0-9a-f]{16}-guide-2027-01-10-before"$/ : /^"[0-9a-f]{16}-guide"$/,
    );
    expect(html).toBe(render(sanitizeResourcesForBundle(resources, site(exam).topicIds), exam));
    for (const header of [etag, `W/${etag}`, '*']) {
      const cached = await request(fetch, '/guide', { headers: { 'If-None-Match': header } });
      expect([cached.status, await cached.text()]).toEqual([304, '']);
    }
    const head = await request(fetch, '/guide', { method: 'HEAD' });
    expect([head.status, head.headers.get('ETag'), await head.text()]).toEqual([200, etag, '']);
    for (const method of ['GET', 'HEAD']) {
      const moved = await request(fetch, '/guide/', { method });
      expect([moved.status, moved.headers.get('Location')]).toEqual([308, '/guide']);
      expect(moved.headers.get('Cache-Control')).toBe('public, max-age=3600');
      expect(moved.headers.get('Content-Security-Policy')).toBe(csp);
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const rejected = await request(fetch, '/guide', { method });
      expect([rejected.status, rejected.headers.get('Allow')]).toEqual([405, 'GET, HEAD']);
      expect(rejected.headers.get('Cache-Control')).toBe('no-store');
    }
    for (const path of ['/guide//', '/guide/x', '/Guide', '/guides'])
      expect((await request(fetch, path)).status, path).toBe(404);

    // 未承認の枠は、画面だけでなく配信物そのものに含めない。
    expect(text).not.toMatch(/pending_human_approval"|人の承認後に掲載/);
    for (const value of resources.resources.filter((entry) => entry.isCommercial)) {
      expect(text).not.toContain(value.id);
      expect(html).not.toContain(value.description);
    }
    const index = await (await request(fetch, '/')).text();
    expect(index).toContain('<div id="app" data-guide="guide">');
    const llms = await (await request(fetch, '/llms.txt')).text();
    expect(llms).toContain(`\n- [試験ガイド](${config.publicUrl}/guide): `);
    const content = (await (await request(fetch, '/api/content')).json()) as Record<string, unknown>;
    expect(Object.keys(content)).toEqual(['exam', 'syllabus', 'questions']);
  });
  it('試験の内容・手順・出典を載せ、禁止語と広告表示を含めない', () => {
    const { config, resources } = site(exam);
    const html = render(resources, exam);
    const data = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)![1]) as {
      '@graph': Record<string, unknown>[];
    };
    expect(data['@graph'][1]).toEqual({
      '@type': 'Article',
      headline: resources.title,
      description: resources.seoDescription,
      inLanguage: 'ja',
      dateModified: resources.updatedAt,
      isAccessibleForFree: true,
      about: { '@type': 'Thing', name: config.name },
      url: `${config.publicUrl}/guide`,
    });
    expect(html).toContain(`<title>${resources.title} | ${config.appTitle}</title>`);
    const texts = [
      ...resources.overview,
      ...(resources.transitionNotice?.points ?? []),
      ...resources.roadmap.flatMap((step) => [step.phase, step.goal, step.recommendedAction]),
    ];
    for (const text of texts) expect(html).toContain(escapeHtml(text));
    for (const { url } of resources.transitionNotice?.references ?? [])
      expect(html).toContain(`<a href="${url}" target="_blank" rel="noopener noreferrer">`);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).not.toMatch(/pr-disclosure|pr-badge|sponsored|参考教材|FAQPage|noindex|準備中/);
    for (const word of FORBIDDEN_LEGAL_WORDS) expect(html, word).not.toContain(word);
  });
});

describe('リンクの行き先', () => {
  it('許可したホストの https URL だけを公的資料として認める', () => {
    for (const url of [
      'https://www.ipa.go.jp/shiken/',
      'https://www.ipa.go.jp/a.html#section',
      'https://WWW.IPA.GO.JP/',
      'https://istqb.org/',
    ])
      expect(isSafeOfficialUrl(url), url).toBe(true);
    for (const url of [
      ...hostileUrls,
      'http://www.ipa.go.jp/',
      '//www.ipa.go.jp/',
      '/guide',
      'https://ipa.go.jp/',
      'https://www.ipa.go.jp.evil.example/',
      'https://evil.example/www.ipa.go.jp',
      'https://www.ipa.go.jp:8443/',
      'https://user:@www.ipa.go.jp/',
      'https://www.ipa.go.jp\\@evil.example/?x',
      'https://www.ipa.go.jp/\n',
      ' https://www.ipa.go.jp/',
      'https://www.ipa.go.jp/\u0000',
      `https://www.ipa.go.jp/${'a'.repeat(512)}`,
      'javascript:alert(1)',
      'data:text/html,x',
      '',
      undefined,
      null,
      ['https://www.ipa.go.jp/'],
    ])
      expect(isSafeOfficialUrl(url), String(url)).toBe(false);
    expect(isSafeHttpsUrl('https://shop.example/item?tag=x')).toBe(true);
  });
  it('サイト内リンクは決めた画面と問題のある分野だけを認める', () => {
    const ids = new Set(['fe-L1']);
    for (const path of ['/', '/#practice', '/#mock', '/#review', '/#syllabus', '/topics/fe-L1'])
      expect(isAllowedGuideLinkPath(path, ids), path).toBe(true);
    for (const path of [
      '/topics/fe-L2',
      '/topics/',
      '/topics/fe-L1/',
      '/topics/fe-L1?x',
      '/#settings',
      '/#practice?question=x',
      '/?q=x',
      '//evil.example',
      'https://evil.example/',
      'javascript:alert(1)',
      undefined,
    ])
      expect(isAllowedGuideLinkPath(path, ids), String(path)).toBe(false);
  });
});

describe('未承認リンクの 3 層の防御（RV-5）', () => {
  /** 検証・ビルド・描画のどこに単独で渡しても、URL が外へ出ないことを確かめる */
  async function expectBlocked(resources: ExamResources, url: string): Promise<void> {
    expect(check(resources), '検証').not.toEqual([]);
    expect(JSON.stringify(sanitize(resources)), 'ビルド').not.toContain(url);
    const { text, fetch } = await bundle({ ...site('fe'), resources });
    expect(text, 'Worker').not.toContain(url);
    for (const html of [render(resources), await (await request(fetch, '/guide')).text()]) {
      expect(html, '描画').not.toContain(escapeHtml(url));
      expect(hrefs(html)).not.toContain(url);
    }
  }
  it.each(hostileUrls)('%s をどの欄に入れても公開しない', async (url) => {
    const notice = copy().transitionNotice!;
    await expectBlocked(withItem(item({ officialUrl: url })), url);
    await expectBlocked(withItem(item({ affiliateUrl: url })), url);
    await expectBlocked(withItem(item({ isCommercial: false, officialUrl: url })), url);
    await expectBlocked(
      withItem(item({ isCommercial: false, approvalStatus: 'approved', affiliateUrl: url })),
      url,
    );
    await expectBlocked(withItem(approved({ officialUrl: url })), url);
    await expectBlocked(
      { ...copy(), transitionNotice: { ...notice, references: [{ label: '参照', url }] } },
      url,
    );
    await expectBlocked({ ...copy(), roadmap: [{ ...copy().roadmap[0], linkPath: url }] }, url);
  });
  it('未承認の商用枠は、許可したホストの URL でも検証で拒否し公開しない', async () => {
    const url = 'https://www.ipa.go.jp/probe';
    await expectBlocked(withItem(item({ officialUrl: url })), url);
    for (const html of [render(withItem(item())), render(sanitize(withItem(item())))])
      expect(html).not.toContain('検査用の教材');
  });
  it('真偽値や承認状態を崩した値は承認済みとして扱わない', () => {
    for (const values of [
      { isCommercial: 'true' },
      { isCommercial: 1 },
      { isCommercial: undefined },
      { approvalStatus: 'APPROVED' },
      { approvalStatus: undefined },
      { affiliateUrl: 'http://shop.example/' },
      { affiliateUrl: 'javascript:alert(1)' },
    ]) {
      const resources = withItem(approved(values as Partial<ResourceItem>));
      expect(matchesSchema(resources) && !check(resources).length, JSON.stringify(values)).toBe(false);
      expect(sanitize(resources).resources).toEqual([]);
      expect(render(resources)).not.toContain('検査用の教材');
      expect(guideModeOf(resources)).toBe('guide');
    }
  });
  it.each<[string, (value: ExamResources) => void, string]>([
    ['別の試験', (value) => (value.exam = 'ap'), '一致しません'],
    ['ID の重複', (value) => value.resources.push(value.resources[0]), '重複'],
    ['承認日の欠落', (value) => (value.resources = [approved({ approvedAt: undefined })]), 'approvedAt'],
    ['承認者の欠落', (value) => (value.resources = [approved({ approvedBy: ' ' })]), 'approvedBy'],
    [
      'URL のない承認',
      (value) => (value.resources = [approved({ affiliateUrl: undefined })]),
      'affiliateUrl',
    ],
    ['本文中の URL', (value) => value.overview.push('詳細は HTTPS://amzn.asia/x'), 'URL が含まれます'],
    ['禁止語', (value) => (value.roadmap[0].goal = '公式の教材'), '禁止語「公式」'],
    ['0 問の分野', (value) => (value.roadmap[0].linkPath = '/topics/none'), 'linkPath'],
  ])('%sを検証で拒否する', (_, edit, message) => {
    const resources = copy();
    edit(resources);
    expect(check(resources).join('\n')).toContain(message);
  });
  it('スキーマにない項目・短すぎる説明・不正な日付を拒否する', () => {
    expect(matchesSchema({ ...copy(), extra: 1 })).toBe(false);
    expect(matchesSchema(withItem({ ...item(), link: 'x' } as ResourceItem))).toBe(false);
    expect(matchesSchema({ ...copy(), seoDescription: '短い' })).toBe(false);
    expect(matchesSchema({ ...copy(), updatedAt: '2027-02-30' })).toBe(false);
  });
});

describe('試験日程（examSchedule）', () => {
  const schedule = () => structuredClone(site('ap').resources.examSchedule!);
  const withSchedule = (edit: (value: ReturnType<typeof schedule>) => void): ExamResources => {
    const value = schedule();
    edit(value);
    return { ...copy('ap'), examSchedule: value };
  };
  const renderAt = (resources: ExamResources, now: string, exam: ExamId = 'ap'): string => {
    const { config, syllabus, questions } = site(exam);
    return renderGuidePage(
      resources,
      { exam: config, syllabus, questions },
      config.publicUrl,
      topicMap(syllabus),
      new Date(now),
    );
  };

  it('公表日程・注記・出典とプランナーへの案内を、スクリプトなしで載せる', () => {
    const html = renderAt(copy('ap'), '2027-02-10T09:00:00+09:00');
    for (const text of [
      '申込受付中・科目A 実施期間中',
      '2027年1月27日（水）10:00〜2月16日（火）17:00',
      '2027年2月6日（土）〜2月19日（金）',
      '2027年3月3日（水）〜3月15日（月）',
      '2027年3月27日（土）',
      ...schedule().notes,
      schedule().specialExam.note,
      '<a class="btn" href="/plan">合格プランナーを開く</a>',
      `<a href="${schedule().sourceUrl}" target="_blank" rel="noopener noreferrer">`,
    ])
      expect(html).toContain(text);
    expect(html.match(/<script/g)).toHaveLength(1);
  });
  it.each<[string, (value: ReturnType<typeof schedule>) => void, string]>([
    ['存在しない日付', (value) => (value.sessions[0].end = '2027-02-30'), '期間が不正'],
    ['逆転した期間', (value) => (value.sessions[1].end = '2027-03-01'), '期間が不正'],
    [
      '存在しない申込日',
      (value) => (value.applicationStart = '2027-02-30T10:00:00+09:00'),
      'applicationStart',
    ],
    ['日本時間でない時刻', (value) => (value.applicationEnd = '2027-02-16T17:00:00Z'), 'applicationEnd'],
    ['締切より後の開始', (value) => (value.applicationStart = '2027-02-17T10:00:00+09:00'), '締切より前'],
    ['存在しない特別措置試験日', (value) => (value.specialExam.date = '2027-02-31'), 'specialExam.date'],
    ['許可していない出典', (value) => (value.sourceUrl = 'https://www.ipa.go.jp/?utm_source=x'), 'sourceUrl'],
    ['別の行き先', (value) => (value.plannerPath = '/plan?exam=a'), 'plannerPath'],
    ['禁止語', (value) => (value.heading = '公式の日程'), '禁止語「公式」'],
    ['本文中の URL', (value) => value.notes.push('https://www.ipa.go.jp/'), 'URL が含まれます'],
  ])('%sを検証で拒否する', (_, edit, message) => {
    expect(check(withSchedule(edit), 'ap').join('\n')).toContain(message);
  });
  it('ほかの試験に日程やプランナーの行き先を入れても、検証で拒否し表示しない', () => {
    for (const exam of ['fe', 'jstqb'] as const) {
      const resources = { ...copy(exam), examSchedule: schedule() };
      expect(check(resources, exam).join('\n')).toContain('応用情報（ap）だけ');
      expect(check(resources, exam).join('\n')).toContain('plannerPath');
      const bundled = sanitizeResourcesForBundle(resources, site(exam).topicIds);
      expect(bundled.examSchedule).not.toHaveProperty('plannerPath');
      for (const html of [render(resources, exam), render(bundled, exam)]) {
        expect(html).not.toMatch(/プランナー|schedule-status/);
        expect(html).toBe(render(copy(exam), exam));
      }
    }
  });
  it('検証を通さずに渡した危険な値も、リンクにもタグにもしない', () => {
    const payload = '"><img src=x onerror=alert(1)>';
    const hostile = withSchedule((value) => {
      value.heading = payload;
      value.notes = [payload];
      value.sessions[0].label = payload;
      value.specialExam.note = payload;
      value.sourceUrl = 'javascript:alert(1)';
      value.sourceLabel = payload;
      value.plannerPath = '//evil.example/plan';
    });
    for (const resources of [hostile, sanitizeResourcesForBundle(hostile, site('ap').topicIds)]) {
      const html = renderAt(resources, '2027-02-10T09:00:00+09:00');
      expect(html).not.toMatch(/<img|href="javascript:|evil\.example/);
      for (const href of hrefs(html)) expect(href).toMatch(/^(?:https:\/\/|\/(?!\/))/);
    }
    expect(matchesSchema({ ...copy('ap'), examSchedule: { ...schedule(), extra: 1 } })).toBe(false);
  });
});

describe('承認済みの参考教材', () => {
  it('h1 の直下に広告表示を出し、リンクに PR と sponsored を付ける', async () => {
    const resources = withItem(approved());
    expect(matchesSchema(resources)).toBe(true);
    expect(check(resources)).toEqual([]);
    const { text, fetch } = await bundle({ ...site('fe'), resources });
    const html = await (await request(fetch, '/guide')).text();
    expect(html).toMatch(/<\/h1><p class="pr-disclosure" role="note"><strong>PR・広告<\/strong>/);
    expect(html).toContain('<h2>参考教材</h2>');
    expect(html).toContain(
      '<a href="https://shop.example/item?tag=approved-22" target="_blank" rel="noopener noreferrer sponsored">検査用の教材</a> <span class="pr-badge">PR</span>',
    );
    // 承認の記録は内部情報なので配信しない。
    expect(text).not.toMatch(/承認者A|approvedBy:|approvedAt:/);
    expect(await (await request(fetch, '/')).text()).toContain('data-guide="guide-resources"');
    expect(await (await request(fetch, '/llms.txt')).text()).toContain('[試験ガイド・参考教材]');
  });
});

describe('悪意のある内容の埋め込み', () => {
  const skeleton = (html: string): string[] =>
    (html.match(/<[^>]*>/g) ?? []).map((tag) => tag.replace(/="[^"]*"/g, '=""'));
  const fill = (text: string): ExamResources => ({
    exam: 'fe',
    updatedAt: text,
    title: text,
    seoDescription: text,
    overview: [text],
    transitionNotice: {
      heading: text,
      verifiedAt: text,
      summary: text,
      points: [text],
      references: [
        { label: text, url: 'https://www.ipa.go.jp/' },
        { label: text, url: text },
      ],
    },
    roadmap: [
      { phase: text, goal: text, recommendedAction: text, linkPath: '/#practice' },
      { phase: text, goal: text, recommendedAction: text, linkPath: text },
    ],
    resources: [
      approved({ title: text, provider: text, description: text }),
      item({ isCommercial: false, title: text, provider: text, description: text, officialUrl: text }),
    ],
  });
  it.each([
    '</script><img src=x onerror=alert(1)>',
    '" onmouseover="alert(1)',
    `&<>'"`,
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '\u2028\u2029$&$1',
  ])('%j を入れてもタグの構造が変わらず、危険なリンクを作らない', (payload) => {
    for (const resources of [fill(payload), sanitize(fill(payload))]) {
      const html = render(resources);
      expect(skeleton(html)).toEqual(skeleton(render(fill('安全'))));
      for (const href of hrefs(html)) expect(href).toMatch(/^(?:https:\/\/|\/)/);
    }
  });
});

describe('アプリからの導線', () => {
  it('リンク名がナビの項目名と衝突しない', () => {
    expect([guideLabel('none'), guideLabel('guide'), guideLabel('guide-resources')]).toEqual([
      '',
      '試験ガイド',
      '試験ガイド・参考教材',
    ]);
    expect(guideLabel('constructor')).toBe('');
    for (const mode of ['guide', 'guide-resources'])
      for (const word of FORBIDDEN_LINK_SUBSTRINGS) expect(guideLabel(mode)).not.toContain(word);
  });
  it.each([
    ['guide', '<a href="/guide">試験ガイド</a>'],
    ['guide-resources', '<a href="/guide">試験ガイド・参考教材</a>'],
    ['none', ''],
    [undefined, ''],
  ])('data-guide が %s のホームと設定画面', async (guide, link) => {
    try {
      for (const hash of ['#home', '#settings']) {
        const page = new ClientPage(hash);
        page.guide = guide;
        await page.load();
        if (link) expect(page.html.split(link)).toHaveLength(2);
        else expect(page.html).not.toContain('/guide');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('resources のないビルドでは Worker が例外を出さず、導線も作らない', async () => {
    const { config, syllabus, questions } = site('fe');
    const { fetch } = await bundle({ config, syllabus, questions });
    expect((await request(fetch, '/guide')).status).toBe(404);
    expect((await request(fetch, '/guide/')).status).toBe(404);
    expect(await (await request(fetch, '/')).text()).toContain('data-guide="none"');
    for (const path of ['/sitemap.xml', '/llms.txt'])
      expect(await (await request(fetch, path)).text()).not.toContain('/guide');
  });
});
