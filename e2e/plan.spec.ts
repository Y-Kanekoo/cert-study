import type { Browser, BrowserContext, Page } from '@playwright/test';
import type { Attempt, Progress, Question, Session } from '../src/shared/types';
import {
  answerCurrent,
  contentFor,
  currentQuestion,
  expect,
  expectContrast,
  fitsWidth,
  screenshot,
  test as base,
  watchCsp,
  type Content,
} from './fixtures';
import { startFixedServer, type FixedServer } from './plan-server';
import { baseURL } from './targets';
import { FORBIDDEN_LEGAL_WORDS } from '../src/shared/seo';

// 「最後の応用情報」合格プランナーの受け入れ条件（E1〜E12）。
// 期待値は手計算で書き、プランナーの計算コードを読み込まない。
const PUBLIC_ORIGIN = 'https://ap-study.ykanekoo.workers.dev';
/** 科目A 最終日まで 40 日、科目B 最終日まで 64 日 */
const NOW = '2027-01-10T12:00:00+09:00';

/** サーバーとブラウザの時計を同じ時刻にそろえる */
const test = base.extend<
  { openAt: (now: string, path: string) => Promise<string> },
  { serverAt: (now: string) => Promise<string> }
>({
  serverAt: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const servers = new Map<string, FixedServer>();
      await use(async (now) => {
        const server = servers.get(now) ?? (await startFixedServer('ap', now));
        servers.set(now, server);
        return server.url;
      });
      await Promise.all([...servers.values()].map((server) => server.stop()));
    },
    { scope: 'worker' },
  ],
  openAt: async ({ page, serverAt }, use) => {
    await use(async (now, path) => {
      const url = await serverAt(now);
      await page.clock.setFixedTime(new Date(now));
      await page.goto(`${url}${path}`);
      return url;
    });
  },
});

const pathOf = (page: Page): string => page.url().slice(new URL(page.url()).origin.length);
const kpi = (page: Page, name: string) => page.locator(`[data-kpi="${name}"] strong`);
/** 入力欄が操作できる（/plan.js が起動した）状態まで待つ */
const ready = (page: Page): Promise<void> => expect(page.locator('#plan-date')).toBeEnabled();
async function choose(page: Page, name: string, value: string): Promise<void> {
  await page.locator(`input[name="${name}"][value="${value}"]`).check();
}
/** ブラウザを新しく開いた別の利用者を再現する */
async function otherUser(
  browser: Browser,
  now: string,
  options: Parameters<Browser['newContext']>[0] = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(now));
  return { context, page };
}
const savedProgress = (page: Page): Promise<Progress | null> =>
  page.evaluate(
    () => JSON.parse(localStorage.getItem('cert-study:ap:progress') ?? 'null') as Progress | null,
  );
const attemptsOf = async (page: Page): Promise<Attempt[]> => (await savedProgress(page))?.attempts ?? [];

test.describe('合格プランナー', () => {
  test('E1: 条件を変えると計画と URL がすぐに変わり、手計算の値と一致する @smoke', async ({
    page,
    openAt,
  }, testInfo) => {
    await openAt(NOW, '/plan');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('最後の応用情報 合格プランナー');
    await ready(page);
    // 既定: 科目A・B の両方、1 日 45 分、ひと通り学習済み（1 問 4 分）
    await expect(kpi(page, 'days-a')).toHaveText('40日');
    await expect(kpi(page, 'days-b')).toHaveText('64日');
    await expect(kpi(page, 'hours')).toHaveText('48時間');
    await expect(kpi(page, 'daily')).toHaveText('11問');
    await expect(kpi(page, 'coverage')).toHaveText('704問');
    expect(pathOf(page)).toBe('/plan');

    await choose(page, 'exam', 'b');
    await expect(kpi(page, 'days-a')).toHaveCount(0);
    await expect(page.locator('#plan-date')).toHaveValue('2027-03-15');
    await page.locator('#plan-date').fill('2027-03-10');
    await choose(page, 'min', '60');
    await choose(page, 'lvl', 'final');
    // 59 日 × 60 分 = 59 時間、60 分 ÷ 3 分 = 20 問、20 問 × 59 日 = 1180 問
    await expect(kpi(page, 'days-b')).toHaveText('59日');
    await expect(kpi(page, 'hours')).toHaveText('59時間');
    await expect(kpi(page, 'daily')).toHaveText('20問');
    await expect(kpi(page, 'coverage')).toHaveText('1180問');
    expect(pathOf(page)).toBe('/plan?exam=b&date=2027-03-10&min=60&lvl=final');

    await choose(page, 'exam', 'a');
    await expect(page.locator('#plan-date')).toHaveValue('2027-02-19');
    await page.locator('#plan-date').fill('2027-02-15');
    await choose(page, 'min', '30');
    await choose(page, 'lvl', 'start');
    await choose(page, 'weak', 'l3');
    await choose(page, 'weak', 'l1');
    // 36 日 × 30 分 = 18 時間、30 分 ÷ 5 分 = 6 問、6 問 × 36 日 = 216 問
    await expect(kpi(page, 'days-a')).toHaveText('36日');
    await expect(kpi(page, 'days-b')).toHaveCount(0);
    await expect(kpi(page, 'hours')).toHaveText('18時間');
    await expect(kpi(page, 'daily')).toHaveText('6問');
    await expect(kpi(page, 'coverage')).toHaveText('216問');
    expect(pathOf(page)).toBe('/plan?exam=a&date=2027-02-15&min=30&lvl=start&weak=l1,l3');

    // 残り 14 日より長くても、総勉強時間が 20 時間に届かないことを理由として示す。
    await expect(page.locator('#not-todo')).toContainText('総勉強時間が20時間に届かない');
    await expect(page.locator('#not-todo')).not.toContainText('残り14日以下');
    await expect(page.locator('#not-todo [data-drop]')).not.toHaveCount(0);
    for (const text of await page.locator('#not-todo [data-drop]').allTextContents())
      expect(text).not.toMatch(/セキュリティ|技術要素/);
    await expect(page.locator('#start-deck')).toHaveAttribute(
      'href',
      '/#practice?section=A&topics=ap-L1,ap-L3&count=10&src=plan',
    );
    await screenshot(page, 'ap', 'plan-edited', testInfo.project.name);
  });

  test('E2: 共有 URL を別のブラウザで開くと同じ計画になり、計測用の値は残らない @smoke', async ({
    page,
    browser,
    openAt,
  }) => {
    const url = await openAt(
      NOW,
      '/plan?utm_source=x&exam=both&date=2027-02-15&bdate=2027-03-10&min=90&lvl=start&weak=l8,l5&utm_campaign=ap_final&fbclid=abc',
    );
    await ready(page);
    const canonical = '/plan?exam=both&date=2027-02-15&bdate=2027-03-10&min=90&lvl=start&weak=l5,l8';
    expect(pathOf(page)).toBe(canonical);
    await expect(page.locator('#share-url')).toHaveValue(`${PUBLIC_ORIGIN}${canonical}`);
    const intent = new URL((await page.locator('#share-x').getAttribute('href'))!);
    expect(`${intent.origin}${intent.pathname}`).toBe('https://x.com/intent/post');
    const text = intent.searchParams.get('text')!;
    expect(text).toContain(`${PUBLIC_ORIGIN}${canonical}`);
    expect(text).not.toContain('utm_');
    for (const word of FORBIDDEN_LEGAL_WORDS) expect(text).not.toContain(word);

    const output = await page.locator('#plan-output').innerHTML();
    const other = await otherUser(browser, NOW);
    try {
      await other.page.goto((await page.locator('#share-url').inputValue()).replace(PUBLIC_ORIGIN, url));
      await ready(other.page);
      expect(pathOf(other.page)).toBe(canonical);
      await expect(other.page.locator('input[name="exam"][value="both"]')).toBeChecked();
      await expect(other.page.locator('#plan-date')).toHaveValue('2027-02-15');
      await expect(other.page.locator('#plan-bdate')).toHaveValue('2027-03-10');
      await expect(other.page.locator('input[name="min"][value="90"]')).toBeChecked();
      await expect(other.page.locator('input[name="lvl"][value="start"]')).toBeChecked();
      await expect(other.page.locator('input[name="weak"]:checked')).toHaveCount(2);
      expect(await other.page.locator('#plan-output').innerHTML()).toBe(output);
    } finally {
      await other.context.close();
    }
    // 計測用の値だけが付いた URL は、条件なしの URL に戻す。
    await page.goto(`${url}/plan?utm_source=x&utm_content=ap-a-0025`);
    await ready(page);
    expect(pathOf(page)).toBe('/plan');
  });

  test('E2: クリップボードが使えない環境では URL を選択して知らせる @smoke', async ({ page, openAt }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await openAt(NOW, '/plan?exam=a&date=2027-02-15&min=45&lvl=mid');
    await ready(page);
    await page.locator('#copy-share').click();
    await expect(page.locator('#share-status')).toContainText('選択した URL をコピーしてください');
    expect(
      await page
        .locator('#share-url')
        .evaluate((input: HTMLInputElement) => [
          document.activeElement === input,
          input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0),
        ]),
    ).toEqual([true, `${PUBLIC_ORIGIN}/plan?exam=a&date=2027-02-15&min=45&lvl=mid`]);
  });

  type DeckCase = { query: string; summary: string; a: number; b: number; weak: number; self: number };
  const majorOf = (content: Content, question: Question): string => {
    const major = content.syllabus.tree.find((node) =>
      node.children?.some((middle) => middle.children?.some((leaf) => leaf.id === question.topic)),
    );
    return major!.id.replace('ap-L', 'l');
  };
  /** 開始リンクから 10 問を解き切り、出題された問題を返す */
  async function solveDeck(page: Page, content: Content): Promise<Question[]> {
    const solved: Question[] = [];
    for (let index = 0; index < 10; index++) {
      await expect(page.locator('.panel > .inline span').first()).toHaveText(`${index + 1} / 10`);
      solved.push(await answerCurrent(page, content, index % 3 ? 'correct' : 'wrong'));
      await expect(page.locator('#next')).toBeEnabled();
      await page.locator('#next').click();
    }
    await expect(page.getByRole('heading', { name: '結果' })).toBeVisible();
    return solved;
  }
  const cases: [string, DeckCase][] = [
    [
      '科目A・B 両方',
      {
        query: 'exam=both&date=2027-02-19&min=45&lvl=mid&weak=l1,l3',
        summary:
          '科目A 7問（うち苦手 5問） + 科目B 3問（必須セキュリティ含む・うち記述セルフ採点 1問） = 計10問',
        a: 7,
        b: 3,
        weak: 5,
        self: 1,
      },
    ],
    [
      '科目B のみ',
      {
        query: 'exam=b&date=2027-03-15&min=45&lvl=mid&weak=l7',
        summary:
          '苦手（システム戦略）1問 + 必須セキュリティ・他分野 9問 = 計10問（うち記述セルフ採点 2問を含む）',
        a: 0,
        b: 10,
        weak: 1,
        self: 2,
      },
    ],
    [
      '科目A のみ',
      {
        query: 'exam=a&date=2027-02-19&min=45&lvl=mid&weak=l5,l9',
        summary: '苦手（プロジェクトマネジメント・企業と法務）7問 + 他分野 3問 = 計10問',
        a: 10,
        b: 0,
        weak: 7,
        self: 0,
      },
    ],
  ];
  for (const [name, deck] of cases)
    test(`E3: 表示した内訳どおりの10問を解き切り、履歴がちょうど10件残る（${name}） @smoke`, async ({
      page,
      request,
      openAt,
    }) => {
      await openAt(NOW, `/plan?${deck.query}`);
      const content = await contentFor(request, 'ap');
      await ready(page);
      await expect(page.locator('#deck-summary')).toHaveText(deck.summary);
      if (deck.self)
        await expect(page.locator('#deck-self')).toHaveText(`記述セルフ採点 ${deck.self} 問を含みます`);
      else await expect(page.locator('#deck-self')).toHaveCount(0);
      await page.locator('#start-deck').click();
      await expect(page.locator('.question')).toBeVisible();
      expect(pathOf(page)).toBe('/#practice');

      const solved = await solveDeck(page, content);
      expect(new Set(solved.map((question) => question.id)).size).toBe(10);
      const weak = new URLSearchParams(deck.query).get('weak')!.split(',');
      const inA = solved.filter((question) => question.section === 'A');
      const inB = solved.filter((question) => question.section === 'B');
      expect([inA.length, inB.length]).toEqual([deck.a, deck.b]);
      const counted = deck.a && deck.b ? inA : solved;
      expect(counted.filter((question) => weak.includes(majorOf(content, question)))).toHaveLength(deck.weak);
      expect(solved.filter((question) => question.type === 'self')).toHaveLength(deck.self);
      if (deck.b)
        expect(inB.filter((question) => question.topic.startsWith('ap-M11')).length).toBeGreaterThan(0);

      const progress = (await savedProgress(page))!;
      expect(progress.attempts.map((attempt) => attempt.questionId)).toEqual(
        solved.map((question) => question.id),
      );
      expect(progress.sessions).toHaveLength(1);
      expect(progress.sessions[0].detail).toEqual({
        mode: 'practice',
        source: 'plan',
        answeredAll: true,
        questionIds: solved.map((question) => question.id),
        flaggedIds: [],
      } satisfies Session['detail']);
    });

  test('E4: 再読み込みで重複せず、プランナーへ戻ると条件が残り、別の10問をすぐ始められる @smoke', async ({
    page,
    request,
    openAt,
  }) => {
    const query = '/plan?exam=both&date=2027-02-15&min=60&lvl=final&weak=l2';
    await openAt(NOW, query);
    const content = await contentFor(request, 'ap');
    await ready(page);
    await page.locator('#start-deck').click();
    await expect(page.locator('.question')).toBeVisible();
    for (let index = 0; index < 2; index++) {
      await answerCurrent(page, content, 'correct');
      await page.locator('#next').click();
    }
    await expect.poll(async () => (await attemptsOf(page)).length).toBe(2);
    await page.reload();
    await expect(page.locator('#practice-form')).toBeVisible();
    await expect(page.locator('.question')).toHaveCount(0);
    expect(await attemptsOf(page)).toHaveLength(2);

    await page.goBack();
    await ready(page);
    expect(pathOf(page)).toBe(query);
    await expect(page.locator('input[name="min"][value="60"]')).toBeChecked();
    await expect(page.locator('input[name="weak"]:checked')).toHaveCount(1);

    await page.locator('#start-deck').click();
    await expect(page.locator('.question')).toBeVisible();
    const first = await solveDeck(page, content);
    await expect.poll(async () => (await attemptsOf(page)).length).toBe(12);
    await page.getByRole('button', { name: '別の10問を解く', exact: true }).click();
    await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 10');
    expect(pathOf(page)).toBe('/#practice');
    const second = await solveDeck(page, content);
    expect(second.filter((question) => first.some(({ id }) => id === question.id))).toEqual([]);
    expect(await attemptsOf(page)).toHaveLength(22);

    await page.getByRole('link', { name: '合格プランナーに戻る', exact: true }).click();
    await ready(page);
    expect(pathOf(page)).toBe(query);
    await expect(page.locator('#plan-date')).toHaveValue('2027-02-15');
    await expect(page.locator('input[name="lvl"][value="final"]')).toBeChecked();
    await expect(page.locator('input[name="weak"][value="l2"]')).toBeChecked();
  });

  test('E5: 試験ガイドが日程の状態を示し、スクリプトなしでプランナーへ案内する @smoke', async ({
    page,
    openAt,
  }, testInfo) => {
    await openAt('2027-02-10T09:00:00+09:00', '/guide');
    const status = page.locator('.schedule-status');
    await expect(status).toContainText('申込受付中です（締切 2027年2月16日（火）17:00・あと6日）');
    await expect(status).toContainText('科目A の実施期間中です（最終日 2月19日（金）まであと9日）');
    await expect(page.locator('main')).toContainText(
      '特別措置試験（2027年3月27日予定）は CBT 方式と申請・申込日程が異なります',
    );
    await expect(
      page.locator('main a[href="https://www.ipa.go.jp/shiken/2026/r08kou_exam.html"]').first(),
    ).toBeVisible();
    await expect(page.locator('script')).toHaveCount(1);
    await expect(page.locator('script')).toHaveAttribute('type', 'application/ld+json');
    await screenshot(page, 'ap', 'guide-schedule', testInfo.project.name);
    await page.getByRole('link', { name: '合格プランナーを開く', exact: true }).click();
    await ready(page);
    expect(pathOf(page)).toBe('/plan');
  });

  test('E6: プランナー専用の OGP カードを配信し、メタ情報が参照する @smoke', async ({
    page,
    request,
    openAt,
  }) => {
    const url = await openAt(NOW, '/plan');
    const card = await request.get(`${url}/plan-og-card.png`);
    expect([card.status(), card.headers()['content-type']]).toEqual([200, 'image/png']);
    expect(card.headers()['cache-control']).toBe('public, max-age=3600');
    for (const name of ['og:image', 'twitter:image'])
      await expect(page.locator(`meta[property="${name}"], meta[name="${name}"]`)).toHaveAttribute(
        'content',
        `${PUBLIC_ORIGIN}/plan-og-card.png`,
      );
    await expect(page.locator('meta[property="og:type"]')).toHaveAttribute('content', 'website');
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${PUBLIC_ORIGIN}/plan`);
    const size = await page.evaluate(async () => {
      const image = new Image();
      image.src = '/plan-og-card.png';
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    });
    expect(size).toEqual([1200, 630]);
  });

  test('E7: 390px と 375px の明暗どちらでも収まり、読みやすく、押しやすい @smoke', async ({
    page,
    openAt,
  }, testInfo) => {
    await openAt(NOW, '/plan?exam=both&date=2027-02-19&min=45&lvl=mid&weak=l1,l5');
    await ready(page);
    for (const [width, height] of [
      [390, 844],
      [375, 667],
    ]) {
      await page.setViewportSize({ width, height });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        const label = `${width} ${colorScheme}`;
        expect(await fitsWidth(page), label).toBe(true);
        for (const selector of [
          'h1',
          '.plan-page h2',
          '.plan-page .muted:not([hidden])',
          '.plan-page .btn:not(.secondary)',
          '.plan-page .btn.secondary',
          '.plan-page .chip:has(input:checked)',
          '.plan-page .chip:has(input:not(:checked))',
          '.plan-page legend',
          '.plan-page .card strong',
          '.plan-page .tag-must',
          '.plan-page .tag-first',
          '.plan-page .tag-later',
          '.plan-page #deck-summary',
          '.plan-page table th',
          '.plan-page table td',
          '.plan-page a:not(.btn)',
          '.breadcrumb a',
        ])
          await expectContrast(page, selector, label);
        const small = await page
          .locator('.breadcrumb a, main a, main button, main .chip, main input[type="date"], main #share-url')
          .evaluateAll((elements) =>
            elements
              .filter((element) => element.getClientRects().length)
              .map((element) => ({ box: element.getBoundingClientRect(), text: element.textContent }))
              .filter(({ box }) => box.width < 44 || box.height < 44)
              .map(({ box, text }) => `${text} ${box.width}×${box.height}`),
          );
        expect(small, `${label} の小さすぎる操作対象`).toEqual([]);
        await screenshot(page, 'ap', `plan-${width}-${colorScheme}`, testInfo.project.name);
      }
    }
  });

  test('E8: 攻撃的な URL を安全な既定値へ直し、例外も CSP 違反も起こさない @smoke', async ({
    page,
    openAt,
    browserName,
  }) => {
    const violations = await watchCsp(page);
    page.on('dialog', (dialog) => {
      void dialog.dismiss();
      throw new Error(`ダイアログが開きました: ${dialog.message()}`);
    });
    const fallback = '/plan?exam=both&date=2027-02-19&min=45&lvl=mid';
    for (const [query, expected] of [
      ['weak=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E', fallback],
      ['exam=%3Cscript%3Ealert(1)%3C/script%3E&lvl=%22%20onfocus%3Dalert(1)', fallback],
      ['date=2027-02-30&bdate=2027-13-01', fallback],
      ['exam=__proto__&lvl=constructor&weak=__proto__,constructor,toString', fallback],
      ['__proto__[exam]=a&constructor=1&min=45', fallback],
      ['min=', fallback],
      ['min=0x1e', fallback],
      ['min=-5', fallback],
      ['min=1e9', fallback],
      ['min=75', '/plan?exam=both&date=2027-02-19&min=60&lvl=mid'],
      ['min=9999', '/plan?exam=both&date=2027-02-19&min=120&lvl=mid'],
      ['exam=a&exam=b&min=30&min=120', '/plan?exam=a&date=2027-02-19&min=30&lvl=mid'],
      ['date=1999-01-01&bdate=9999-12-31', '/plan?exam=both&date=2027-02-06&min=45&lvl=mid'],
      ['weak=l9,l2,l2,l10,L1,', `${fallback}&weak=l2,l9`],
      ['weak=l1,l2,l3,l4,l5,l6,l7,l8,l9', fallback],
      ['exam=%E0%A4%A&weak=%00', fallback],
    ]) {
      await openAt(NOW, `/plan?${query}`);
      await ready(page);
      expect(pathOf(page), query).toBe(expected);
      const text = (await page.locator('body').textContent()) ?? '';
      expect(text, query).not.toMatch(/NaN|Infinity|undefined|null|-\d+\s*(?:日|問|時間)/);
      await expect(page.locator('main img, main script, main iframe')).toHaveCount(0);
      // WebKit のプロジェクトは画面撮影のため CSP を迂回する。違反の検査は Chromium だけで行う。
      if (browserName === 'chromium') expect(await violations(), query).toEqual([]);
    }
  });

  type Phase = 'before' | 'open' | 'closed';
  const boundaries: [string, Phase, Phase, Phase, string, string][] = [
    // 日時, 申込, 科目A, 科目B, 見出し, 今日の10問の科目
    ['2027-01-27T09:59:00+09:00', 'before', 'before', 'before', '申込受付は本日 10:00 開始', 'AB'],
    ['2027-01-27T10:00:00+09:00', 'open', 'before', 'before', '申込受付中・科目A 開始まであと10日', 'AB'],
    ['2027-02-16T16:59:00+09:00', 'open', 'open', 'before', '申込受付中・科目A 実施期間中', 'AB'],
    ['2027-02-16T17:00:00+09:00', 'closed', 'open', 'before', '申込受付は終了・科目A 実施期間中', 'AB'],
    ['2027-02-19T12:00:00+09:00', 'closed', 'open', 'before', '申込受付は終了・科目A 実施期間中', 'AB'],
    ['2027-02-20T00:00:00+09:00', 'closed', 'closed', 'before', '科目A は終了・科目B 開始まであと11日', 'B'],
    ['2027-03-03T00:00:00+09:00', 'closed', 'closed', 'open', '科目B 実施期間中', 'B'],
    ['2027-03-15T23:59:00+09:00', 'closed', 'closed', 'open', '科目B 実施期間中', 'B'],
    [
      '2027-03-16T00:00:00+09:00',
      'closed',
      'closed',
      'closed',
      '2026年度後期の CBT 方式の試験期間は終了しました',
      'B',
    ],
  ];
  for (const [now, application, subjectA, subjectB, heading, section] of boundaries)
    test(`E9: ${now} の申込・科目A・科目B の状態を正しく示す @smoke`, async ({ page, openAt }) => {
      const url = await openAt(now, '/guide');
      for (const path of ['/guide', '/plan']) {
        if (path === '/plan') {
          await page.goto(`${url}${path}`);
          await ready(page);
        }
        const status = page.locator('.schedule-status');
        await expect(status).toHaveAttribute('data-application', application);
        await expect(status).toHaveAttribute('data-subject-a', subjectA);
        await expect(status).toHaveAttribute('data-subject-b', subjectB);
        await expect(status.locator('strong').first()).toContainText(heading);
        const text = (await page.locator('main').textContent()) ?? '';
        expect(text).toContain('特別措置試験（2027年3月27日予定）は CBT 方式と申請・申込日程が異なります');
        expect(text).not.toMatch(/NaN|Infinity|undefined|-\d+\s*(?:日|問|時間)/);
        expect(text.includes('CBT 方式の試験期間は終了しました')).toBe(subjectB === 'closed');
        expect(text.includes('申込受付は 2027年2月16日（火）17:00 に締め切られました')).toBe(
          application === 'closed',
        );
        expect(text.includes('科目A（CBT 方式）の実施期間は 2月19日（金）で終了しました')).toBe(
          subjectA === 'closed',
        );
      }
      await expect(page.locator('input[name="exam"]:checked')).toHaveValue(
        subjectA === 'closed' ? 'b' : 'both',
      );
      await expect(page.locator('#start-deck')).toHaveAttribute(
        'href',
        `/#practice?section=${section}&count=10&src=plan`,
      );
      // 終わった科目A を含む共有 URL を開いても、科目B の計画と出題に切り替える。
      await page.goto(`${url}/plan?exam=both&date=2027-02-10&min=45&lvl=mid&weak=l9`);
      await ready(page);
      await expect(page.locator('#start-deck')).toHaveAttribute(
        'href',
        `/#practice?section=${section}&topics=ap-L9&count=10&src=plan`,
      );
      await expect(kpi(page, 'days-a')).toHaveCount(subjectA === 'closed' ? 0 : 1);
      if (section === 'B')
        await expect(page.locator('#deck-summary')).toContainText(
          '※「企業と法務（L9）」は科目Bの収録がありません',
        );
    });

  test('E9: 開いたまま日付が変わっても、画面に戻ると計画を作り直す @smoke', async ({ page, openAt }) => {
    await openAt('2027-02-19T23:59:00+09:00', '/plan');
    await ready(page);
    await expect(kpi(page, 'days-a')).toHaveText('0日');
    await expect(page.locator('#start-deck')).toHaveAttribute('href', /section=AB/);
    await page.clock.setFixedTime(new Date('2027-02-20T00:00:00+09:00'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.locator('.schedule-status')).toHaveAttribute('data-subject-a', 'closed');
    await expect(kpi(page, 'days-a')).toHaveCount(0);
    await expect(page.locator('#start-deck')).toHaveAttribute('href', /section=B&/);
  });

  test('E10: プランナーは応用情報だけで公開し、ほかの試験には導線も置かない @smoke', async ({
    page,
    request,
  }) => {
    const paths = ['/plan', '/plan/', '/plan.js', '/plan-og-card.png'];
    for (const path of paths)
      expect((await request.get(`${baseURL('ap')}${path}`)).status(), `ap ${path}`).toBe(200);
    for (const exam of ['fe', 'jstqb'] as const) {
      for (const path of paths)
        for (const headers of [undefined, { 'If-None-Match': '*' }]) {
          const response = await request.get(`${baseURL(exam)}${path}`, { headers, maxRedirects: 0 });
          expect(response.status(), `${exam} ${path}`).toBe(404);
        }
      for (const path of ['/#home', '/#settings', '/guide']) {
        await page.goto(`${baseURL(exam)}${path}`);
        await expect(page.locator('h1')).toBeVisible();
        await expect(page.locator('a[href^="/plan"]')).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText('プランナー');
      }
      // 応用情報の出題指定を付けても、従来どおり練習の設定画面を出す。
      await page.goto(`${baseURL(exam)}/#practice?section=A&count=10&src=plan`);
      await expect(page.locator('#practice-form')).toBeVisible();
      await page.goto('about:blank');
    }
    for (const path of ['/#home', '/#settings']) {
      await page.goto(`${baseURL('ap')}${path}`);
      await expect(page.getByRole('link', { name: '合格プランナー', exact: true })).toHaveAttribute(
        'href',
        '/plan',
      );
    }
  });

  test('E11: 既存の直接起動を優先し、模擬試験中に始めてもタイマーを残さない @smoke', async ({
    page,
    request,
    serverAt,
  }) => {
    const url = await serverAt(NOW);
    const content = await contentFor(request, 'ap');
    const question = content.questions.find((item) => item.type === 'mcq')!;
    const deck = 'section=A&topics=ap-L5&count=10&src=plan';
    await page.clock.install({ time: new Date(NOW) });

    await page.goto(`${url}/#practice?question=${question.id}&${deck}`);
    await expect(page.locator('.question')).toHaveText(question.question);
    await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 1');
    await page.goto('about:blank');
    await page.goto(`${url}/?utm_source=x&utm_content=%3Cscript%3E#practice?${deck}`);
    await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 10');
    expect(pathOf(page)).toBe('/#practice');
    await page.goto('about:blank');
    await page.goto(`${url}/#practice?topic=${question.topic}`);
    await expect(page.locator('[name="topic"]')).toHaveValue(question.topic);

    await page.getByRole('link', { name: '模擬試験' }).click();
    await page.locator('[data-mock="ap-A-mini"]').click();
    await expect(page.locator('#timer')).toBeVisible();
    await page.evaluate((hash) => (location.hash = hash), `#practice?${deck}`);
    await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 10');
    await expect(page.locator('#timer')).toHaveCount(0);
    await page.clock.fastForward(60 * 60_000);
    await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 10');
    expect(await savedProgress(page)).toBeNull();
    expect((await currentQuestion(page, content)).section).toBe('A');

    // 出題の指定がない移動は、従来どおり画面を切り替える。
    await page.evaluate(() => (location.hash = '#analytics'));
    await expect(page.getByRole('heading', { name: '弱点トピック' })).toBeVisible();
  });

  test('E12: JavaScript が無効でも日程・既定の計画・演習リンクを使える @smoke', async ({
    browser,
    serverAt,
  }) => {
    const url = await serverAt(NOW);
    const { context, page } = await otherUser(browser, NOW, { javaScriptEnabled: false });
    try {
      await page.goto(`${url}/plan`);
      await expect(page.locator('#schedule')).toContainText('2027年2月6日（土）〜2月19日（金）');
      await expect(page.locator('#schedule')).toContainText('2027年3月3日（水）〜3月15日（月）');
      await expect(page.locator('#schedule')).toContainText('2027年1月27日（水）10:00〜2月16日（火）17:00');
      await expect(kpi(page, 'days-a')).toHaveText('40日');
      await expect(kpi(page, 'hours')).toHaveText('48時間');
      await expect(page.locator('#not-todo [data-drop]').first()).toBeVisible();
      await expect(page.locator('#roadmap li').first()).toBeVisible();
      await expect(page.locator('noscript p')).toBeVisible();
      await expect(page.locator('#plan-date')).toBeDisabled();
      for (const href of ['/#mock', '/guide'])
        await expect(page.locator(`main a[href="${href}"]`)).toBeVisible();
      await page.locator('#start-deck').click();
      await expect(page.locator('.boot-fallback')).toBeVisible();
      await page.goBack();
      await page.locator('main a[href="/guide"]').click();
      await expect(page.getByRole('heading', { level: 1 })).toContainText('試験ガイド');
    } finally {
      await context.close();
    }
  });
});
