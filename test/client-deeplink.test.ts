import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { continuationPool, resolveDeepLink } from '../src/client/logic';
import { escapeHtml } from '../src/shared/seo';
import { exams, loadExam } from '../scripts/content';
import {
  emptyProgress,
  type Attempt,
  type ExamConfig,
  type ExamId,
  type Progress,
  type Question,
  type Syllabus,
} from '../src/shared/types';

const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const banks = Object.fromEntries(
  await Promise.all(exams.map(async (exam) => [exam, (await loadExam(exam)).questions] as const)),
) as Record<ExamId, Question[]>;
const question = (exam: ExamId, id: string): Question => banks[exam].find((item) => item.id === id)!;
// sns-draft-queue が投稿に付ける URL と同じ形式。
const utm = (id: string): string =>
  `/?utm_source=x&utm_medium=social&utm_campaign=daily_question&utm_content=${id}`;

/** 1 つのタブを表す。URL と localStorage を保ったまま読み込み直せる */
class Tab {
  html = '';
  text = '';
  url: URL;
  storage = new Map<string, string>();
  replaced: string[] = [];
  alert = vi.fn();
  /** false にすると履歴 API のない環境になる */
  hasHistory = true;
  server: Progress | null = null;
  private listeners = new Map<string, () => void>();
  private hashChange: (() => void) | undefined;

  constructor(
    readonly exam: ExamId,
    path: string,
    readonly questions: Question[] = banks[exam],
  ) {
    this.url = new URL(path, 'https://study.example');
  }

  async load(): Promise<this> {
    vi.resetModules();
    this.html = '';
    this.text = '';
    this.hashChange = undefined;
    const element = (key: string) => ({
      dataset: this.dataset(key),
      checked: true,
      value: '自分の回答',
      addEventListener: (_type: string, listener: () => void) => this.listeners.set(key, listener),
    });
    const root = {};
    Object.defineProperties(root, {
      innerHTML: {
        get: () => this.html,
        set: (value: string) => {
          this.html = value;
          this.listeners.clear();
        },
      },
      textContent: { get: () => this.text, set: (value: string) => (this.text = value) },
    });
    vi.stubGlobal('document', {
      getElementById: () => root,
      querySelector: (selector: string) =>
        selector.startsWith('#') && this.html.includes(`id="${selector.slice(1)}"`)
          ? element(selector)
          : null,
      querySelectorAll: (selector: string) => {
        const name = selector.slice(1, -1);
        return [...this.html.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map((match) =>
          element(`${name}=${match[1]}`),
        );
      },
    });
    const url = (): URL => this.url;
    vi.stubGlobal('location', {
      get hash() {
        return url().hash;
      },
      set hash(value: string) {
        url().hash = value;
      },
      get search() {
        return url().search;
      },
      get pathname() {
        return url().pathname;
      },
    });
    const history = {
      replaceState: (_state: unknown, _title: string, next: string) => {
        this.replaced.push(next);
        this.url = new URL(next, this.url);
      },
    };
    vi.stubGlobal('history', this.hasHistory ? history : undefined);
    vi.stubGlobal('window', {
      addEventListener: (_type: string, listener: () => void) => (this.hashChange = listener),
    });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => this.storage.get(key) ?? null,
      setItem: (key: string, value: string) => this.storage.set(key, value),
    });
    vi.stubGlobal('alert', this.alert);
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (path === '/api/content')
        return Response.json({
          exam: read<ExamConfig>(`content/${this.exam}/exam.json`),
          syllabus: read<Syllabus>(`content/${this.exam}/syllabus.json`),
          questions: this.questions,
        });
      if (!this.server) throw new Error(`想定外の通信: ${path}`);
      if (path === '/api/attempts')
        this.server.attempts.push(...(JSON.parse(String(init?.body)) as Attempt[]));
      return Response.json(path === '/api/progress' ? this.server : { ok: true });
    });
    await import('../src/client/app');
    await vi.waitFor(() => expect(this.hashChange).toBeDefined());
    return this;
  }
  private dataset(key: string): Record<string, string> {
    const [name, value] = key.split('=');
    return value === undefined ? {} : { [name.replace('data-', '')]: value };
  }
  click(key: string): void {
    const listener = this.listeners.get(key);
    if (!listener) throw new Error(`クリックできません: ${key}`);
    listener();
  }
  go(hash: string): void {
    this.url.hash = hash;
    this.hashChange?.();
  }
  get path(): string {
    return `${this.url.pathname}${this.url.search}${this.url.hash}`;
  }
  get attempts(): Attempt[] {
    const saved = this.storage.get(`cert-study:${this.exam}:progress`);
    return saved ? (JSON.parse(saved) as Progress).attempts : [];
  }
  get choices(): number[] {
    return [...this.html.matchAll(/data-(?:choice|multi)="(\d)"/g)].map((match) => Number(match[1]));
  }
  async answer(choice: number): Promise<void> {
    this.click(`data-choice=${choice}`);
    await vi.waitFor(() => expect(this.html).toContain('class="feedback"'));
  }
  async finish(): Promise<void> {
    this.click('#next');
    await vi.waitFor(() => expect(this.html).toContain('<h2>結果</h2>'));
  }
}
const showsQuestion = (tab: Tab, item: Question): void => {
  expect(tab.html).toContain('<span>1 / 1</span>');
  expect(tab.html).toContain(`<p class="question">${escapeHtml(item.question)}</p>`);
};
const showsHome = (tab: Tab): void => expect(tab.html).toContain('<h2>学習ダッシュボード</h2>');

beforeEach(() => {
  // 先頭を末尾へ送る並びに固定し、シャッフルの有無を判別できるようにする。
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('外部リンクからの起動', () => {
  it.each<[string, ExamId, string, string]>([
    ['X の投稿', 'ap', 'ap-a-0025', utm('ap-a-0025')],
    ['?q=', 'fe', 'fe-a-0001', '/?q=fe-a-0001'],
    ['公開ページ', 'fe', 'fe-a-0001', '/#practice?question=fe-a-0001'],
    ['公開ページの指定を優先', 'fe', 'fe-a-0001', `${utm('fe-a-0002')}#practice?question=fe-a-0001`],
    ['?q= を utm_content より優先', 'fe', 'fe-a-0001', `${utm('fe-a-0002')}&q=fe-a-0001`],
    ['空の指定から次の候補へ', 'fe', 'fe-a-0001', `${utm('fe-a-0001')}&q=#practice?question=`],
    ['不正な指定から次の候補へ', 'fe', 'fe-a-0001', `${utm('fe-a-0001')}&q=zzz#practice?question=%3Cb%3E`],
    ['前後の空白', 'fe', 'fe-a-0001', '/?q=%20fe-a-0001%20'],
    ['複数選択', 'jstqb', 'jstqb-0201', '/?q=jstqb-0201'],
  ])('%s: 指定の問題を元の選択肢の順序で始め、URL から指定を消す', async (_, exam, id, path) => {
    const tab = await new Tab(exam, path).load();
    showsQuestion(tab, question(exam, id));
    expect(tab.choices).toEqual(question(exam, id).choices!.map((_choice, index) => index));
    expect(tab.replaced).toEqual(['/#practice']);
    expect(tab.path).toBe('/#practice');
    expect(tab.attempts).toHaveLength(0);
    expect(tab.alert).not.toHaveBeenCalled();
  });
  it('記述式の問題も始められる', async () => {
    const tab = await new Tab('ap', utm('ap-b-0005')).load();
    showsQuestion(tab, question('ap', 'ap-b-0005'));
    expect(tab.html).toContain('id="self-reveal"');
  });
  it('解答後に再読み込みしても同じ問題を始めず、履歴は 1 件のまま', async () => {
    const tab = await new Tab('fe', utm('fe-a-0001')).load();
    await tab.answer(question('fe', 'fe-a-0001').answer!);
    await vi.waitFor(() => expect(tab.attempts).toHaveLength(1));
    for (let i = 0; i < 2; i++) {
      await tab.load();
      expect(tab.html).toContain('id="practice-form"');
      expect(tab.html).not.toContain('class="question"');
      expect(tab.attempts).toHaveLength(1);
    }
    expect(tab.attempts[0]).toMatchObject({ questionId: 'fe-a-0001', correct: true, mode: 'practice' });
    expect(tab.replaced).toEqual(['/#practice']);
  });
  it('ホームへ移って再読み込みしても問題へ引き戻さない', async () => {
    const tab = await new Tab('fe', '/?q=fe-a-0001').load();
    tab.go('#home');
    showsHome(tab);
    await tab.load();
    showsHome(tab);
    expect(tab.path).toBe('/#home');
  });
  it.each([
    ['未知の ID', '/?q=fe-a-9999'],
    ['別の試験の ID', utm('ap-a-0025')],
    ['空文字', '/?q='],
    ['空白だけ', '/?utm_content=%20'],
    ['65 文字', `/?q=${'a'.repeat(65)}`],
    ['タグ', '/?q=%3Cscript%3Ealert(1)%3C/script%3E'],
    ['不正な符号化', '/?utm_content=%E0%A4%A'],
    ['継承プロパティ', '/?q=__proto__'],
    ['公開ページ形式の未知の ID', '/#practice?question=%22%3E%3Cimg%20src=x%20onerror=alert(1)%3E'],
  ])('%s: エラーも警告も出さずホームへ戻す', async (_, path) => {
    const tab = await new Tab('fe', path).load();
    showsHome(tab);
    expect(tab.replaced).toEqual(['/']);
    expect(tab.path).toBe('/');
    expect(tab.text).toBe('');
    expect(tab.html).not.toMatch(/<script|<img/);
    expect(tab.alert).not.toHaveBeenCalled();
  });
  it.each([
    ['指定なし', '/', '学習ダッシュボード'],
    ['無関係な計測用の値', '/?utm_source=x', '学習ダッシュボード'],
    ['分野の指定', '/#practice?topic=fe-M01-01', '<option value="fe-M01-01" selected>'],
    ['ほかの画面', `${utm('fe-a-0001')}#settings`, '<h2>設定</h2>'],
  ])('%s: URL を書き換えず通常の画面を出す', async (_, path, expected) => {
    const tab = await new Tab('fe', path).load();
    expect(tab.html).toContain(expected);
    expect(tab.replaced).toEqual([]);
    expect(tab.path).toBe(path);
  });
  it('履歴 API がなくても例外を出さず、指定の問題とトークンの保存を処理する', async () => {
    const link = new Tab('fe', '/?q=fe-a-0001');
    link.hasHistory = false;
    await link.load();
    showsQuestion(link, question('fe', 'fe-a-0001'));
    const invalid = new Tab('fe', '/?q=fe-a-9999');
    invalid.hasHistory = false;
    showsHome(await invalid.load());
    const token = new Tab('fe', '/#token=secret');
    token.hasHistory = false;
    token.server = emptyProgress();
    await token.load();
    expect(token.storage.get('cert-study:fe:token')).toBe('secret');
    for (const tab of [link, invalid, token]) expect([tab.text, tab.replaced]).toEqual(['', []]);
  });
  it('トークン付きの URL でもサーバーに 1 回だけ記録する', async () => {
    const tab = new Tab('fe', `${utm('fe-a-0001')}#token=secret`);
    tab.server = emptyProgress();
    await tab.load();
    showsQuestion(tab, question('fe', 'fe-a-0001'));
    expect(tab.path).toBe('/#practice');
    expect(tab.storage.get('cert-study:fe:token')).toBe('secret');
    await tab.answer(0);
    await vi.waitFor(() => expect(tab.server?.attempts).toHaveLength(1));
    await tab.load();
    expect(tab.html).toContain('id="practice-form"');
    expect(tab.server.attempts).toHaveLength(1);
    expect(tab.attempts).toHaveLength(0);
  });
});

describe('合格プランナーからの起動', () => {
  const deck = '#practice?section=AB&topics=ap-L1&count=10&src=plan';
  const session = (value: string | null | Error): void =>
    void vi.stubGlobal('sessionStorage', {
      getItem: () => {
        if (value instanceof Error) throw value;
        return value;
      },
    });
  const counter = (tab: Tab): string => /<span>(\d+ \/ \d+)<\/span>/.exec(tab.html)?.[1] ?? '';
  async function solve(tab: Tab): Promise<void> {
    for (let index = 1; index <= 10; index++) {
      expect(counter(tab)).toBe(`${index} / 10`);
      const before = tab.attempts.length;
      if (tab.html.includes('id="self-reveal"')) {
        tab.click('#self-reveal');
        tab.click('data-score=1');
      } else tab.click(`data-choice=${tab.choices[0]}`);
      await vi.waitFor(() => expect(tab.attempts).toHaveLength(before + 1));
      tab.click('#next');
    }
    await vi.waitFor(() => expect(tab.html).toContain('<h2>結果</h2>'));
  }
  const backLink = (tab: Tab): string | undefined =>
    /<a class="btn secondary" href="([^"]*)">合格プランナーに戻る<\/a>/.exec(tab.html)?.[1];

  it('10問を始めて URL から指定を消し、再読み込みでは始め直さない', async () => {
    const tab = await new Tab('ap', `/${deck}`).load();
    expect(counter(tab)).toBe('1 / 10');
    expect(tab.replaced).toEqual(['/#practice']);
    await tab.load();
    expect(tab.html).toContain('id="practice-form"');
    expect(tab.attempts).toHaveLength(0);
  });
  it('既存の question= を優先し、無効な utm_content には邪魔されない', async () => {
    const single = await new Tab('ap', `/${deck}&question=ap-a-0025`).load();
    showsQuestion(single, question('ap', 'ap-a-0025'));
    for (const search of ['/?utm_content=%3Cscript%3E', utm('ap-a-9999'), utm('ap-a-0025')]) {
      const tab = await new Tab('ap', `${search}${deck}`).load();
      expect(counter(tab), search).toBe('1 / 10');
      expect(tab.path).toBe('/#practice');
    }
  });
  it('hashchange では src=plan だけを処理し、ほかの移動は従来どおり描画する', async () => {
    const tab = await new Tab('ap', '/').load();
    showsHome(tab);
    tab.go(deck);
    expect(counter(tab)).toBe('1 / 10');
    tab.go('#settings');
    expect(tab.html).toContain('<h2>設定</h2>');
    for (const hash of [
      '#practice?question=ap-a-0025',
      '#practice?section=C&src=plan',
      '#practice?section=A&count=10',
    ]) {
      tab.go(hash);
      expect(tab.html, hash).toContain('id="practice-form"');
      expect(tab.path).toBe(`/${hash}`);
    }
  });
  it('模擬試験の途中で始めたら、残り時間の計測を 1 回だけ止める', async () => {
    const start = vi.fn(() => 77);
    const stop = vi.fn();
    vi.stubGlobal('setInterval', start);
    const tab = await new Tab('ap', '/#mock').load();
    vi.stubGlobal('clearInterval', stop);
    tab.click('data-mock=ap-A-mini');
    expect(tab.html).toContain('id="timer"');
    tab.go(deck);
    expect(counter(tab)).toBe('1 / 10');
    expect(tab.html).not.toContain('id="timer"');
    expect(stop.mock.calls).toEqual([[77]]);
    tab.go('#home');
    showsHome(tab);
    expect([start.mock.calls.length, stop.mock.calls.length]).toEqual([1, 1]);
    expect(tab.attempts).toHaveLength(0);
  });
  it('解き切ると計画の演習として記録し、別の10問と戻り先を示す', async () => {
    const tab = await new Tab('ap', `/${deck}`).load();
    session('exam=a&date=2027-02-15&min=30&lvl=final&weak=l1&utm_source=x');
    await solve(tab);
    const saved = JSON.parse(tab.storage.get('cert-study:ap:progress')!) as Progress;
    expect(saved.sessions).toHaveLength(1);
    expect(saved.sessions[0].detail).toEqual({
      mode: 'practice',
      source: 'plan',
      answeredAll: true,
      questionIds: saved.attempts.map(({ questionId }) => questionId),
      flaggedIds: [],
    });
    expect(backLink(tab)).toMatch(/^\/plan\?exam=a&amp;date=[\d-]+&amp;min=30&amp;lvl=final&amp;weak=l1$/);
    expect(tab.html).not.toContain('id="continue-topic"');
    tab.click('#next-deck');
    expect(counter(tab)).toBe('1 / 10');
    await solve(tab);
    const ids = tab.attempts.map(({ questionId }) => questionId);
    expect(new Set(ids).size).toBe(20);
  });
  it.each<[string, string | null | Error, RegExp]>([
    ['保存なし', null, /^\/plan$/],
    ['参照の拒否', new Error('拒否'), /^\/plan$/],
    [
      '危険な値',
      '"><img src=x onerror=alert(1)>&weak=javascript:alert(1)&exam=__proto__',
      /^\/plan\?exam=(?:both|b)&amp;date=[\d-]+&amp;min=45&amp;lvl=mid$/,
    ],
  ])('sessionStorage が%sでも安全な戻り先にする', async (_, value, expected) => {
    const tab = await new Tab('ap', `/${deck}`).load();
    session(value);
    await solve(tab);
    expect(backLink(tab)).toMatch(expected);
    expect(tab.html).not.toContain('<img');
  });
  it('応用情報のホームと設定にだけ導線を出し、ほかの試験では指定を無視する', async () => {
    const link = '<a href="/plan">合格プランナー</a>';
    for (const exam of exams)
      for (const path of ['/', '/#settings']) {
        const tab = await new Tab(exam, path).load();
        expect(tab.html.includes(link), `${exam} ${path}`).toBe(exam === 'ap');
        if (exam !== 'ap') expect(tab.html).not.toMatch(/プランナー|\/plan/);
      }
    for (const exam of ['fe', 'jstqb'] as const) {
      const tab = await new Tab(exam, '/#practice?section=A&count=10&src=plan').load();
      expect(tab.html).toContain('id="practice-form"');
      expect(tab.replaced).toEqual([]);
    }
  });
  it('問題が 0 問なら、例外も警告も出さず練習の画面を出す', async () => {
    const tab = await new Tab('ap', `/${deck}`, []).load();
    expect(tab.text).toBe('');
    expect(tab.html).toContain('id="practice-form"');
    expect(tab.alert).not.toHaveBeenCalled();
  });
});

describe('結果画面の続きの導線', () => {
  const bank = (rest: number): Question[] =>
    Array.from({ length: rest + 1 }, (_, index) => ({
      ...question('fe', 'fe-a-0001'),
      id: `same-${index}`,
      question: `同じ分野 ${index}`,
    })).concat({ ...question('fe', 'fe-a-0001'), id: 'other', topic: 'fe-M01-02', question: '別の分野' });
  const open = async (rest: number): Promise<Tab> => {
    const tab = await new Tab('fe', '/?q=same-0', bank(rest)).load();
    await tab.answer(0);
    await tab.finish();
    return tab;
  };
  it.each([
    [1, 1],
    [4, 4],
    [5, 5],
    [7, 5],
  ])('ほかに %i 問あれば「%i問解く」と示し、その数だけ始める', async (rest, count) => {
    const tab = await open(rest);
    expect(tab.html).toContain(`>同じ分野を続けて${count}問解く</button>`);
    tab.click('#continue-topic');
    expect(tab.html).toContain(`<span>1 / ${count}</span>`);
    // 続きの演習は通常どおり選択肢を並べ替える。
    expect(tab.choices).toEqual([1, 2, 3, 0]);
    const seen: string[] = [];
    for (let i = 0; i < count; i++) {
      seen.push(/<p class="question">([^<]*)</.exec(tab.html)![1]);
      await tab.answer(0);
      tab.click('#next');
    }
    expect(new Set(seen).size).toBe(count);
    expect(seen.every((text) => /^同じ分野 [1-9]$/.test(text))).toBe(true);
    await vi.waitFor(() => expect(tab.html).toContain('<h2>結果</h2>'));
    expect(tab.html).not.toContain('id="continue-topic"');
    expect(tab.attempts).toHaveLength(count + 1);
  });
  it('ほかに問題がなければボタンを出さず、その旨を示す', async () => {
    const tab = await open(0);
    expect(tab.html).not.toContain('id="continue-topic"');
    expect(tab.html).not.toContain('0問解く');
    expect(tab.html).toContain('この分野のほかの問題はありません。');
    tab.click('#go-home');
    showsHome(tab);
    expect(tab.path).toBe('/#home');
  });
  it('続きの候補から解いた問題と別の分野を除く', () => {
    const questions = bank(2);
    expect(continuationPool('fe-M01-01', [{ id: 'same-0' }], questions).map((item) => item.id)).toEqual([
      'same-1',
      'same-2',
    ]);
    expect(continuationPool('unknown', [], questions)).toEqual([]);
  });
});

describe('問題と結果の表示', () => {
  it('分野を ID ではなく名前で示し、JSTQB には K レベルを添える', async () => {
    const fe = await new Tab('fe', '/?q=fe-a-0001').load();
    expect(fe.html).toContain('<p class="muted">基礎理論 / 基礎理論 / 離散数学・難易度 2</p>');
    const jstqb = await new Tab('jstqb', '/?q=jstqb-0201').load();
    expect(jstqb.html).toMatch(/<p class="muted">第1章 テストの基礎 \/ [^<]+・難易度 1・K1<\/p>/);
    expect(jstqb.html).not.toContain('>FL-1.1.1');
  });
  it('記述式の結果に自己評価・自分の回答・模範解答・採点観点・解説を示す', async () => {
    const item = question('ap', 'ap-b-0005');
    const tab = await new Tab('ap', utm(item.id)).load();
    tab.click('#self-reveal');
    tab.click('data-score=1');
    await vi.waitFor(() => expect(tab.attempts).toHaveLength(1));
    await tab.finish();
    const review = tab.html.slice(tab.html.indexOf('<div class="self-review">'));
    for (const text of ['自己評価:</strong> 一部できた', '自分の回答', item.modelAnswer!, item.explanation])
      expect(review).toContain(text);
    for (const point of item.rubric!) expect(review).toContain(`<li>${point}</li>`);
  });
});

describe('resolveDeepLink', () => {
  it.each(exams)('%s の全問題をどの形式でも解決する', (exam) => {
    for (const item of banks[exam])
      for (const [hash, search] of [
        [`#practice?question=${item.id}`, ''],
        ['', `?q=${item.id}`],
        ['#home', new URL(utm(item.id), 'https://study.example').search],
      ])
        expect(resolveDeepLink(hash, search, banks[exam])).toEqual({ question: item, hadParam: true });
  });
  it('指定がなければ hadParam を false にする', () => {
    expect(resolveDeepLink('', '', banks.fe)).toEqual({ question: null, hadParam: false });
    expect(resolveDeepLink('#home?question=fe-a-0001', '', banks.fe).hadParam).toBe(false);
  });
});
