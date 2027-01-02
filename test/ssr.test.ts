import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exams, loadExam } from '../scripts/content';
import { topicMap } from '../src/shared/content';
import { FORBIDDEN_LEGAL_WORDS, escapeHtml, renderLlmsTxt } from '../src/shared/seo';
import type { ExamResources } from '../src/shared/resources';
import type { ExamConfig, ExamId, Question, Syllabus } from '../src/shared/types';
import {
  listSitemapPaths,
  relatedQuestions,
  renderQuestionPage,
  renderTopicPage,
  topicLevelLabel,
  type SiteContent,
} from '../src/worker/ssr';

type Env = { DB: D1Database; TOKEN_SHA256: string };
type Fetch = (request: Request, env: Env, now?: Date) => Promise<Response>;
type Site = SiteContent & { fetch: Fetch };
type JsonLd = { '@context': string; '@graph': (Record<string, unknown> & { '@type': string })[] };

// 公開ページが D1 に触れたら必ず失敗させる。
const env: Env = {
  DB: new Proxy({} as D1Database, {
    get: (_, key) => {
      throw new Error(`公開ページが D1 を参照しました: ${String(key)}`);
    },
  }),
  TOKEN_SHA256: '',
};
const urlCounts: Record<ExamId, number> = { fe: 455, ap: 455, jstqb: 366 };
const questionCounts: Record<ExamId, number> = { fe: 325, ap: 324, jstqb: 272 };
/** 応用情報の /guide と /plan は日付で内容が変わるため、時刻を固定する */
const NOW = new Date('2027-01-10T12:00:00+09:00');
const sites = new Map<ExamId, Site>();

async function loadWorker(content: SiteContent, resources?: ExamResources): Promise<Fetch> {
  vi.resetModules();
  vi.stubGlobal('__EXAM__', content.exam.exam);
  vi.stubGlobal('__CONTENT__', content);
  vi.stubGlobal('__RESOURCES__', resources);
  vi.stubGlobal('__PLAN_JS__', content.exam.exam === 'ap' ? 'PLAN_JS' : undefined);
  for (const name of ['HTML', 'APP_JS', 'APP_CSS', 'MANIFEST', 'SOURCES']) vi.stubGlobal(`__${name}__`, name);
  return (await import('../src/worker/index')).handleRequest;
}
function site(exam: ExamId): Site {
  const value = sites.get(exam);
  if (!value) throw new Error(`${exam} の Worker がありません`);
  return value;
}
const request = (fetch: Fetch, path: string, init?: RequestInit, origin = 'https://study.example') =>
  fetch(new Request(`${origin}${path}`, init), env, NOW);
const attribute = (html: string, pattern: RegExp): string => pattern.exec(html)?.[1] ?? '';
const title = (html: string): string => attribute(html, /<title>([^<]*)<\/title>/);
function jsonLd(html: string): JsonLd {
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  expect(scripts[0][1]).not.toMatch(/[<>&\u2028\u2029]/);
  return JSON.parse(scripts[0][1]) as JsonLd;
}
/** 値を除いたタグの並び。利用者データがタグや属性を増やせば必ず変わる */
const skeleton = (html: string): string[] =>
  (html.match(/<[^>]*>/g) ?? []).map((tag) => tag.replace(/="[^"]*"/g, '=""'));

beforeAll(async () => {
  for (const exam of exams) {
    const { config, syllabus, questions, resources } = await loadExam(exam);
    const content = {
      exam: config,
      syllabus,
      questions: questions.filter((question) => question.status === 'verified'),
    };
    sites.set(exam, { ...content, fetch: await loadWorker(content, resources) });
  }
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe.each(exams)('%s のサイトマップと公開ページ', (exam) => {
  it('全 URL が 200 を返し、正規 URL・構造化データ・title・リンクが整合する', async () => {
    const { fetch, exam: config, questions } = site(exam);
    const xml = await (await request(fetch, '/sitemap.xml')).text();
    const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]);
    expect(locs).toHaveLength(urlCounts[exam]);
    expect(new Set(locs).size).toBe(locs.length);
    expect(locs.join('\n')).not.toContain('?');
    const paths = locs.map((loc) => {
      expect(loc.startsWith(`${config.publicUrl}/`)).toBe(true);
      return loc.slice(config.publicUrl.length);
    });
    const pages = paths.filter((path) => path !== '/');
    expect(pages.filter((path) => path.startsWith('/q/'))).toEqual(questions.map((q) => `/q/${q.id}`));
    expect(questions).toHaveLength(questionCounts[exam]);
    const known = new Set(paths);
    const titles = new Set<string>();
    for (const path of pages) {
      const response = await request(fetch, path, undefined, 'http://preview.example');
      expect(response.status, path).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      const html = await response.text();
      const url = `${config.publicUrl}${path}`;
      expect(attribute(html, /<link rel="canonical" href="([^"]*)"/)).toBe(url);
      expect(attribute(html, /property="og:url" content="([^"]*)"/)).toBe(url);
      expect(attribute(html, /property="og:title" content="([^"]*)"/)).toBe(title(html));
      expect(attribute(html, /<meta name="description" content="([^"]*)"/)).not.toBe('');
      const data = jsonLd(html);
      const guide = path === '/guide';
      const plan = exam === 'ap' && path === '/plan';
      expect(data['@graph'].map((item) => item['@type'])).toEqual([
        'BreadcrumbList',
        guide ? 'Article' : plan ? 'WebApplication' : 'LearningResource',
      ]);
      expect(data['@graph'][1].url).toBe(url);
      const crumbs = data['@graph'][0].itemListElement as { position: number; item: string }[];
      expect(crumbs.map((crumb) => crumb.position)).toEqual(crumbs.map((_, index) => index + 1));
      expect(crumbs[0].item).toBe(`${config.publicUrl}/`);
      expect(crumbs.at(-1)?.item).toBe(url);
      expect(html).not.toMatch(/FAQPage|\/\?q=|noindex|undefined|\[object/);
      expect(html).not.toMatch(/<style|<[^>]*\s(?:style|on[a-z]+)=/);
      // 合格プランナーだけは、構造化データに加えて同じ Origin のスクリプトを 1 つ読み込む。
      expect(html.match(/<script/g)).toHaveLength(plan ? 2 : 1);
      if (plan) expect(html).toContain('<script type="module" src="/plan.js"></script>');
      expect(html.match(/<h1/g)).toHaveLength(1);
      expect(html).toContain(escapeHtml(config.disclaimer));
      // サイト内リンクはサイトマップにあるページか、アプリへの # リンクだけ。
      const appLink = guide
        ? /^\/#(?:practice|mock|review|syllabus)$/
        : plan
          ? /^\/#(?:mock|practice\?section=(?:A|B|AB)&amp;count=10&amp;src=plan)$/
          : /^\/#practice\?(?:question|topic)=[\w.-]+$/;
      for (const [, href] of html.matchAll(/<a [^>]*href="(\/[^"]*)"/g))
        expect(known.has(href) || appLink.test(href), href).toBe(true);
      expect(titles.has(title(html)), `title の重複: ${title(html)}`).toBe(false);
      titles.add(title(html));
    }
    expect(titles.size).toBe(urlCounts[exam] - 1);
  });
  it('全問題の選択肢を元の順序で示し、正解・解説・アプリへのリンクを載せる', async () => {
    const { fetch, questions } = site(exam);
    for (const question of questions) {
      const html = await (await request(fetch, `/q/${question.id}`)).text();
      const choices = attribute(html, /<ol class="ssr-choices">([\s\S]*?)<\/ol>/);
      expect([...choices.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1])).toEqual(
        (question.choices ?? []).map((choice, index) => `${'アイウエオ'[index]}. ${escapeHtml(choice)}`),
      );
      const answer = attribute(html, /<details class="ssr-answer">([\s\S]*?)<\/details>/);
      expect(answer).toContain(escapeHtml(question.explanation));
      if (question.type === 'self') {
        expect(answer).toContain(escapeHtml(question.modelAnswer));
        for (const point of question.rubric ?? []) expect(answer).toContain(escapeHtml(point));
      } else {
        const correct = question.type === 'multi' ? question.answers! : [question.answer!];
        expect(attribute(answer, /<p class="ssr-correct">正解: ([\s\S]*?)<\/p>/)).toBe(
          correct
            .map((index) => `${'アイウエオ'[index]}. ${escapeHtml(question.choices![index])}`)
            .join('、'),
        );
      }
      // 解答は折りたたみの外に出さない。
      expect(html.match(/class="ssr-correct"/g)?.length ?? 0).toBe(question.type === 'self' ? 0 : 1);
      if (question.code) expect(html).toContain(`<pre class="code">${escapeHtml(question.code)}</pre>`);
      expect(html).toContain(`href="/#practice?question=${question.id}"`);
      expect(html).toContain(`href="/#practice?topic=${question.topic}"`);
      expect(html).not.toContain(`href="/q/${question.id}"`);
      expect(html.includes('科目')).toBe(exam !== 'jstqb' || JSON.stringify(question).includes('科目'));
    }
  });
  it('全ページが ETag で 304、HEAD で空本文、末尾スラッシュで 308 を返す', async () => {
    const { fetch, syllabus, questions } = site(exam);
    const dated = exam === 'ap' ? ['/guide', '/plan'] : [];
    const pages = listSitemapPaths(syllabus, questions, exam === 'ap' ? dated : ['/guide']).slice(1);
    const tags = new Set<string>();
    for (const path of pages) {
      const head = await request(fetch, path, { method: 'HEAD' });
      const etag = head.headers.get('ETag') ?? '';
      expect([head.status, await head.text()], path).toEqual([200, '']);
      expect(etag).toBe(
        dated.includes(path)
          ? `"dev-${path.slice(1)}-2027-01-10-before"`
          : path === '/guide'
            ? '"dev-guide"'
            : `"dev-${path.startsWith('/q/') ? 'q' : 't'}-${path.split('/')[2]}"`,
      );
      expect(head.headers.get('Cache-Control')).toBe('public, no-cache');
      tags.add(etag);
      for (const header of [etag, `W/${etag}`, '*']) {
        const cached = await request(fetch, path, { headers: { 'If-None-Match': header } });
        expect([cached.status, await cached.text(), cached.headers.get('ETag')]).toEqual([304, '', etag]);
      }
      for (const method of ['GET', 'HEAD']) {
        const moved = await request(fetch, `${path}/`, { method, headers: { 'If-None-Match': '*' } });
        expect([moved.status, moved.headers.get('Location')]).toEqual([308, path]);
        expect(moved.headers.get('Cache-Control')).toBe('public, max-age=3600');
        expect(moved.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
      }
    }
    expect(tags.size).toBe(pages.length);
    expect((await request(fetch, pages[0], { headers: { 'If-None-Match': '"other"' } })).status).toBe(200);
    expect((await request(fetch, pages[0], { method: 'POST' })).status).toBe(405);
  });
  it('未知の ID と不正なパスは If-None-Match: * や HEAD でも 404 を返す', async () => {
    const { fetch, questions, syllabus } = site(exam);
    const { id } = questions[0];
    const other = exams.find((value) => value !== exam)!;
    for (const path of [
      '/q',
      '/q/',
      '/q//',
      '/q/nonexistent',
      '/q/nonexistent/',
      `/q/${id}/extra`,
      `/q/${id}//`,
      `/q/${id.toUpperCase()}`,
      `/q/${site(other).questions[0].id}`,
      `/q/${id}%2F`,
      '/q/%E0%A4%A',
      '/q/%3Cscript%3E',
      '/q/constructor',
      '/topics',
      '/topics/',
      '/topics/nonexistent',
      '/topics/nonexistent/',
      `/topics/${syllabus.tree[0].id}/extra`,
      `/topics/${id}`,
      `/q/${syllabus.tree[0].id}`,
      '/topics/__proto__',
    ])
      for (const method of ['GET', 'HEAD']) {
        const response = await request(fetch, path, { method, headers: { 'If-None-Match': '*' } });
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('ETag')).toBeNull();
        const body = await response.text();
        if (method === 'HEAD') expect(body).toBe('');
        else expect(body).toContain('<meta name="robots" content="noindex" />');
      }
  });
  it('テンプレートの文言に団体との関係を誤認させる語を使わない', () => {
    const { exam: config, syllabus } = site(exam);
    // 問題文や分野名には正当な用例があるため、中立な内容を流し込んで文言だけを検査する。
    const neutral: Syllabus = {
      ...syllabus,
      tree: [{ id: 'a', title: '甲', k: 2, children: [{ id: 'b', title: '乙', k: 2 }] }],
    };
    const base = {
      ...site(exam).questions[0],
      topic: 'b',
      question: '問',
      explanation: '説',
      keywords: ['語'],
    };
    const questions: Question[] = [
      { ...base, id: 'x1', choices: ['一', '二', '三', '四'], choiceNotes: ['い', 'ろ', 'は', 'に'] },
      { ...base, id: 'x2', type: 'self', modelAnswer: '例', rubric: ['点'], choices: undefined },
    ];
    const content = { exam: config, syllabus: neutral, questions };
    const topics = topicMap(neutral);
    const pages = [
      ...questions.map((question) => renderQuestionPage(question, content, config.publicUrl, topics)),
      ...[...topics.values()].map((nodes) => renderTopicPage(nodes, content, config.publicUrl, topics)),
      renderTopicPage(topics.get('b')!, { ...content, questions: [] }, config.publicUrl, topics),
    ];
    for (const page of pages)
      for (const word of FORBIDDEN_LEGAL_WORDS) expect(page, word).not.toContain(word);
  });
});

describe('悪意のある内容の埋め込み', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '</script><img src=x onerror=alert(1)>',
    '" onmouseover="alert(1)',
    `' onfocus='alert(1)' autofocus='`,
    `&<>'"`,
    '--><svg/onload=alert(1)>',
    '</title></details></pre><iframe src="javascript:alert(1)">',
    '\u2028\u2029$&$1',
  ];
  const build = (text: string): string[] => {
    const config = { ...site('fe').exam };
    for (const key of ['name', 'shortName', 'appTitle', 'disclaimer', 'copyrightNotice'] as const)
      config[key] = text;
    const syllabus: Syllabus = {
      ...site('fe').syllabus,
      tree: [
        {
          id: `root${text}`,
          title: text,
          children: [
            { id: `leaf${text}`, title: text },
            { id: `empty${text}`, title: text },
          ],
        },
      ],
    };
    const base: Question = {
      id: `q1${text}`,
      exam: 'fe',
      topic: `leaf${text}`,
      type: 'mcq',
      difficulty: 1,
      section: 'A',
      question: text,
      code: text,
      choices: [text, text, text, text],
      answer: 1,
      choiceNotes: [text, text, text, text],
      explanation: text,
      keywords: [text],
      status: 'verified',
      origin: 'original',
    };
    const questions: Question[] = [
      base,
      { ...base, id: `q2${text}`, type: 'multi', answer: undefined, answers: [0, 2] },
      { ...base, id: `q3${text}`, type: 'self', choices: undefined, modelAnswer: text, rubric: [text] },
    ];
    const content = { exam: config, syllabus, questions };
    const topics = topicMap(syllabus);
    return [
      ...questions.map((question) => renderQuestionPage(question, content, config.publicUrl, topics)),
      ...[...topics.values()].map((nodes) => renderTopicPage(nodes, content, config.publicUrl, topics)),
    ];
  };
  it.each(payloads)('%j を入れてもタグ・属性・JSON-LD の構造が変わらない', (payload) => {
    const safe = build('安全');
    build(payload).forEach((html, index) => {
      expect(skeleton(html)).toEqual(skeleton(safe[index]));
      const data = jsonLd(html);
      expect(JSON.stringify(data)).toContain(
        JSON.stringify(payload.replace(/\s+/g, ' ').trim()).slice(1, -1),
      );
      for (const [, href] of html.matchAll(/href="([^"]*)"/g)) expect(href).not.toMatch(/^\s*javascript:/i);
    });
  });
});

describe('一覧と関連問題', () => {
  const fixture = (): SiteContent => {
    const { exam, syllabus, questions } = site('fe');
    const tree = [
      {
        id: 'L1',
        title: '一',
        children: [
          {
            id: 'M1',
            title: '二',
            children: [
              { id: 'S1', title: '三' },
              { id: 'S2', title: '四' },
            ],
          },
          { id: 'M2', title: '五', children: [{ id: 'S3', title: '六' }] },
        ],
      },
      { id: 'L2', title: '七', children: [{ id: 'S4', title: '八' }] },
    ];
    const make = (id: string, topic: string): Question => ({ ...questions[0], id, topic, question: id });
    return {
      exam,
      syllabus: { ...syllabus, tree },
      questions: [make('a', 'S1'), make('b', 'S1'), make('c', 'S2')],
    };
  };
  it('0 問の分野をサイトマップと llms.txt から自動で除外する', async () => {
    const content = fixture();
    expect(listSitemapPaths(content.syllabus, content.questions)).toEqual([
      '/',
      '/topics/L1',
      '/topics/M1',
      '/topics/S1',
      '/topics/S2',
      '/q/a',
      '/q/b',
      '/q/c',
    ]);
    expect(listSitemapPaths(content.syllabus, [])).toEqual(['/']);
    const llms = renderLlmsTxt(content.exam, content.syllabus, content.questions, 'https://x.example');
    expect(llms).toContain(
      '- [一](https://x.example/topics/L1): 3問\n  - [二](https://x.example/topics/M1): 3問\n',
    );
    expect(llms).not.toMatch(/topics\/(?:M2|S3|L2|S4)/);

    const fetch = await loadWorker(content);
    expect(await (await request(fetch, '/sitemap.xml')).text()).not.toMatch(/topics\/(?:M2|S3|L2|S4)/);
    // resources.json のない試験では、試験ガイドを公開も案内もしない。
    for (const path of ['/guide', '/guide/'])
      for (const method of ['GET', 'HEAD'])
        expect((await request(fetch, path, { method })).status, `${method} ${path}`).toBe(404);
    for (const path of ['/sitemap.xml', '/llms.txt'])
      expect(await (await request(fetch, path)).text()).not.toContain('/guide');
    const empty = await request(fetch, '/topics/S4');
    const html = await empty.text();
    expect(empty.status).toBe(200);
    expect(html).toContain('<meta name="robots" content="noindex, follow" />');
    expect(html).toContain('準備中');
    expect(html).not.toContain('/#practice');
    const parent = await (await request(fetch, '/topics/L1')).text();
    expect(parent).toContain('<li><a href="/topics/M1">二</a><span class="stats">3問</span></li>');
    expect(parent).toContain('<li>五<span class="stats">0問</span></li>');
  });
  it('関連問題は同じ分野を優先し、足りない分だけ親の分野から補う', () => {
    const content = fixture();
    const topics = topicMap(content.syllabus);
    const ids = (questions: Question[], id: string): string[] =>
      relatedQuestions(
        questions.find((q) => q.id === id)!,
        questions,
        topics,
      ).map((q) => q.id);
    expect(ids(content.questions, 'a')).toEqual(['b', 'c']);
    expect(ids(content.questions, 'c')).toEqual(['a', 'b']);
    const many = [...'abcdefgh'].map((id) => ({ ...content.questions[0], id }));
    expect(ids(many, 'f')).toEqual(['g', 'h', 'a', 'b', 'c']);
    expect(ids([content.questions[0]], 'a')).toEqual([]);
    expect(relatedQuestions({ ...content.questions[0], topic: 'unknown' }, many, topics)).toEqual([]);
  });
  it('階層の呼び名を試験ごとに返す', () => {
    expect([0, 1, 2, 3].map((depth) => topicLevelLabel('jstqb', depth))).toEqual([
      '章',
      '節',
      '学習目的',
      '分類',
    ]);
    for (const exam of ['fe', 'ap'] as const)
      expect([0, 1, 2].map((depth) => topicLevelLabel(exam, depth))).toEqual(['大分類', '中分類', '小分類']);
  });
  it('権利表記のない試験でも llms.txt に空の段落を作らない', () => {
    const { exam, syllabus, questions } = fixture();
    const config: ExamConfig = { ...exam, copyrightNotice: undefined };
    const llms = renderLlmsTxt(config, syllabus, questions, 'https://x.example');
    expect(llms).not.toMatch(/undefined|\n\n\n/);
  });
});
