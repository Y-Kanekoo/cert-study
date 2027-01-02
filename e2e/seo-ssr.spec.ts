import {
  answerCurrent,
  contentFor,
  expect,
  expectContrast,
  fitsWidth,
  openExam,
  progressFor,
  resetExam,
  screenshot,
  test,
  watchCsp,
} from './fixtures';
import { baseURL, exams } from './targets';
import { FORBIDDEN_LEGAL_WORDS, FORBIDDEN_LINK_SUBSTRINGS, OG_IMAGE, ogImageAlt } from '../src/shared/seo';

for (const exam of exams) {
  test.describe(`${exam} 公開ページと SEO`, () => {
    test('クローラ向け情報を正規 URL で返す @smoke', async ({ request }) => {
      const { publicUrl } = (await contentFor(request, exam)).exam;
      const robots = await request.get(`${baseURL(exam)}/robots.txt`);
      expect(robots.headers()['content-type']).toBe('text/plain; charset=utf-8');
      expect(await robots.text()).toContain(`\nSitemap: ${publicUrl}/sitemap.xml\n`);
      const sitemap = await request.get(`${baseURL(exam)}/sitemap.xml`);
      expect(sitemap.headers()['content-type']).toBe('application/xml; charset=utf-8');
      const xml = await sitemap.text();
      const { questions } = await contentFor(request, exam);
      expect(xml).toContain(`<loc>${publicUrl}/</loc>`);
      expect(xml).toContain(`<loc>${publicUrl}/guide</loc>`);
      for (const question of questions) {
        expect(xml).toContain(`<loc>${publicUrl}/q/${question.id}</loc>`);
        expect(xml).toContain(`<loc>${publicUrl}/topics/${question.topic}</loc>`);
      }
      expect(xml).not.toContain('/?q=');
      const llms = await request.get(`${baseURL(exam)}/llms.txt`);
      expect(llms.headers()['content-type']).toBe('text/plain; charset=utf-8');
      expect(await llms.text()).toContain(`](${publicUrl}/)`);
      expect(await llms.text()).toContain(`[試験ガイド](${publicUrl}/guide)`);
      expect((await request.get(`${baseURL(exam)}/icon.svg`)).status()).toBe(200);
      expect((await request.get(`${baseURL(exam)}/favicon.ico`)).status()).toBe(204);
    });

    // 画面遷移で 404 を開くと Chromium 自身がコンソールエラーを出すため、API 要求で確かめる。
    test('未知のパスは 404、公開資源は 304 を返す @smoke', async ({ request }) => {
      for (const path of ['/no-such-page', '/q/nonexistent', '/topics/nonexistent'])
        for (const headers of [undefined, { 'If-None-Match': '*' }]) {
          const response = await request.get(`${baseURL(exam)}${path}`, { headers });
          expect(response.status()).toBe(404);
          expect(response.headers()['cache-control']).toBe('no-store');
          expect(await response.text()).toContain('<meta name="robots" content="noindex" />');
        }
      const { id, topic } = (await contentFor(request, exam)).questions[0];
      for (const path of [`/q/${id}`, `/topics/${topic}`]) {
        const moved = await request.get(`${baseURL(exam)}${path}/`, { maxRedirects: 0 });
        expect([moved.status(), moved.headers().location]).toEqual([308, path]);
      }
      for (const path of ['/', '/app.js', '/app.css', '/api/content', `/q/${id}`, `/topics/${topic}`]) {
        const first = await request.get(`${baseURL(exam)}${path}`);
        expect(first.headers()['cache-control']).toBe('public, no-cache');
        const second = await request.get(`${baseURL(exam)}${path}`, {
          headers: { 'If-None-Match': first.headers().etag },
        });
        expect(second.status()).toBe(304);
      }
      const health = await request.get(`${baseURL(exam)}/api/health`);
      expect(health.headers()['cache-control']).toBe('no-store');
      const index = await request.get(`${baseURL(exam)}/index.html`, { maxRedirects: 0 });
      expect([index.status(), index.headers().location]).toEqual([301, '/']);
    });

    test('メタ情報・免責フッター・注記を CSP 違反なしで表示する @smoke', async ({
      page,
      request,
    }, testInfo) => {
      const { exam: config } = await contentFor(request, exam);
      const cspViolations = await watchCsp(page);
      await openExam(page, exam);
      await expect(page).toHaveTitle(config.appTitle);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `${config.publicUrl}/`);
      await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', config.ogTitle!);
      const jsonLd = await page.locator('script[type="application/ld+json"]').textContent();
      expect(JSON.parse(jsonLd ?? '')).toMatchObject({
        '@type': 'WebApplication',
        url: `${config.publicUrl}/`,
      });
      await expect(page.locator('.boot-fallback')).toHaveCount(0);
      await expect(page.getByRole('status')).toHaveClass('banner banner-info');
      await expect(page.locator('.notes-list li')).toHaveText(config.notes);
      const footer = page.getByRole('contentinfo');
      await expect(footer).toContainText(config.disclaimer!);
      await expect(footer).toContainText(config.copyrightNotice!);
      await expect(footer.getByRole('link')).toHaveText(config.siblings!.map((sibling) => sibling.name));
      const links = await footer.getByRole('link').allTextContents();
      for (const word of FORBIDDEN_LINK_SUBSTRINGS) expect(links.join('\n')).not.toContain(word);
      const text = (await footer.textContent()) ?? '';
      for (const word of FORBIDDEN_LEGAL_WORDS) expect(text).not.toContain(word);
      for (const sibling of config.siblings!)
        await expect(footer.getByRole('link', { name: sibling.name })).toHaveAttribute('href', sibling.url);
      expect(await fitsWidth(page)).toBe(true);
      expect(await cspViolations()).toEqual([]);
      await screenshot(page, exam, 'seo-footer', testInfo.project.name);
    });

    test('問題ページで自己確認し、アプリで同じ問題を始める @smoke', async ({ page, request }, testInfo) => {
      const content = await contentFor(request, exam);
      const question = content.questions.find((item) => item.code) ?? content.questions[0];
      const url = `${content.exam.publicUrl}/q/${question.id}`;
      const cspViolations = await watchCsp(page);
      await page.goto(`${baseURL(exam)}/q/${question.id}`);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(question.id);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', url);
      await expect(page.locator('.question')).toHaveText(question.question);
      await expect(page.locator('.ssr-choices li')).toHaveText(
        question.choices!.map((choice, index) => `${'アイウエオ'[index]}. ${choice}`),
      );
      await expect(page.locator('.ssr-correct')).toBeHidden();
      await page.getByText('正解と解説を見る').click();
      await expect(page.locator('.ssr-correct')).toBeVisible();
      await expect(page.locator('.ssr-answer')).toContainText(question.explanation);
      expect(await fitsWidth(page)).toBe(true);
      await screenshot(page, exam, 'ssr-question', testInfo.project.name);
      expect(await cspViolations()).toEqual([]);

      await page.getByRole('link', { name: 'この問題をアプリで解く' }).click();
      await expect(page.locator('.nav')).toBeVisible();
      await expect(page.locator('.question')).toHaveText(question.question);
      expect(new URL(page.url()).hash).toBe('#practice');
    });

    test('分野ページから下位の分野・問題・アプリの練習へ移る @smoke', async ({ page, request }, testInfo) => {
      const content = await contentFor(request, exam);
      const [major] = content.syllabus.tree;
      const middle = major.children![0];
      const cspViolations = await watchCsp(page);
      await page.goto(`${baseURL(exam)}/topics/${major.id}`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(major.title);
      expect(await fitsWidth(page)).toBe(true);
      await screenshot(page, exam, 'ssr-topic', testInfo.project.name);
      await page.locator(`.ssr-list a[href="/topics/${middle.id}"]`).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(middle.title);
      await expect(page.locator('.breadcrumb li')).toHaveText(['ホーム', major.title, middle.title]);
      await page.locator('.ssr-list a[href^="/q/"]').first().click();
      await expect(page.locator('.question')).toBeVisible();
      await page.getByRole('link', { name: 'このトピックの問題一覧' }).click();
      expect(await cspViolations()).toEqual([]);
      const topic = new URL(page.url()).pathname.split('/')[2];
      await page.getByRole('link', { name: 'この分野をアプリで練習する' }).click();
      await expect(page.locator('[name="topic"]')).toHaveValue(topic);
    });

    test('投稿のリンクから 1 問だけ始め、再読み込みしても重複して記録しない @smoke', async ({
      page,
      request,
    }, testInfo) => {
      await resetExam(request, exam);
      const content = await contentFor(request, exam);
      const question = content.questions.find(
        (item) =>
          item.type === 'mcq' && content.questions.filter((other) => other.topic === item.topic).length > 1,
      )!;
      await openExam(page, exam, true);
      await page.goto(
        `${baseURL(exam)}/?utm_source=x&utm_medium=social&utm_campaign=daily_question&utm_content=${question.id}`,
      );
      await expect(page.locator('.question')).toHaveText(question.question);
      await expect(page.locator('.choice')).toHaveText(
        question.choices!.map((choice, index) => `${'アイウエ'[index]}. ${choice}`),
      );
      expect(page.url()).toBe(`${baseURL(exam)}/#practice`);
      await answerCurrent(page, content, 'correct');
      await expect.poll(async () => (await progressFor(request, exam)).attempts.length).toBe(1);
      await page.reload();
      await expect(page.locator('#practice-form')).toBeVisible();
      await expect(page.locator('.question')).toHaveCount(0);
      expect((await progressFor(request, exam)).attempts).toHaveLength(1);

      await page.goto(`${baseURL(exam)}/?q=${question.id}`);
      await answerCurrent(page, content, 'correct');
      await page.locator('#next').click();
      const rest = content.questions.filter((item) => item.topic === question.topic).length - 1;
      const count = Math.min(5, rest);
      await expect(page.locator('#continue-topic')).toHaveText(`同じ分野を続けて${count}問解く`);
      await screenshot(page, exam, 'deeplink-result', testInfo.project.name);
      await page.locator('#continue-topic').click();
      await expect(page.locator('.panel > .inline span').first()).toHaveText(`1 / ${count}`);
      await resetExam(request, exam);
    });

    test('無効な ID の投稿リンクはエラーを出さずトップを表示する', async ({ page }) => {
      for (const query of ['q=nonexistent', 'utm_content=%3Cscript%3Ealert(1)%3C%2Fscript%3E', 'q=']) {
        await page.goto(`${baseURL(exam)}/?${query}`);
        await expect(page.getByRole('heading', { name: '学習ダッシュボード' })).toBeVisible();
        expect(page.url()).toBe(`${baseURL(exam)}/`);
      }
    });

    test('明暗どちらの配色でもリンクとボタンのコントラスト比が 4.5 以上になる @smoke', async ({
      page,
      request,
    }, testInfo) => {
      const content = await contentFor(request, exam);
      const { id, topic } = content.questions[0];
      const common = ['.siblings a', '.btn:not(.secondary, .danger)'];
      // 各ページに実在する要素だけを挙げる。0 件なら expectContrast が失敗する。
      const targets: [string, string[]][] = [
        ['/', [...common, '.btn.secondary', '.source a', '.guide-link a', '.nav a[aria-current="page"]']],
        ['/#settings', [...common, '.btn.secondary', '.btn.danger', '.panel a']],
        [`/q/${id}`, [...common, '.btn.secondary', '.breadcrumb a', '.ssr-list a']],
        [`/topics/${topic}`, [...common, '.breadcrumb a', '.ssr-list a']],
        ['/guide', [...common, '.btn.secondary', '.breadcrumb a', '.guide-card h3 a']],
      ];
      for (const [colorScheme, background] of [
        ['light', 'rgb(244, 246, 251)'],
        ['dark', 'rgb(17, 24, 39)'],
      ] as const) {
        await page.emulateMedia({ colorScheme });
        for (const [path, selectors] of targets) {
          await page.goto(`${baseURL(exam)}${path}`);
          await expect(page.locator('h1')).toBeVisible();
          await expect(page.locator('body')).toHaveCSS('background-color', background);
          for (const selector of selectors) await expectContrast(page, selector, `${colorScheme} ${path}`);
          if (path.startsWith('/topics/'))
            await screenshot(page, exam, `ssr-topic-${colorScheme}`, testInfo.project.name);
        }
        await page.goto(`${baseURL(exam)}/#mock`);
        await page.locator('[data-mock]').first().click();
        await answerCurrent(page, content, 'correct');
        await expectContrast(page, '.palette button.answered', `${colorScheme} /#mock`);
        await page.goto('about:blank');
      }
    });

    test('不正トークンで接続に失敗したときだけ警告のバナーを表示する', async ({ page }) => {
      await page.goto(`${baseURL(exam)}/#token=wrong`);
      await expect(page.locator('h1')).toBeVisible();
      await expect(page.getByRole('status')).toHaveClass('banner banner-warn');
    });

    test('JavaScript が無効でも初期 HTML を読める', async ({ browser, request }) => {
      const { exam: config } = await contentFor(request, exam);
      const context = await browser.newContext({ javaScriptEnabled: false });
      try {
        const page = await context.newPage();
        await page.goto(baseURL(exam));
        await expect(page.locator('.boot-title')).toHaveText(config.appTitle);
        await expect(page.locator('.boot-fallback')).toContainText(config.disclaimer!);
        await page.locator('.boot-fallback a').first().click();
        await page.locator('.ssr-list a[href^="/q/"]').first().click();
        await page.getByText('正解と解説を見る').click();
        await expect(page.locator('.ssr-answer h2').first()).toBeVisible();
      } finally {
        await context.close();
      }
    });
  });
}

for (const exam of exams)
  test(`${exam} の OGP カードを配信し、全種類のページが参照する @smoke`, async ({ page, request }) => {
    const { exam: config, questions } = await contentFor(request, exam);
    const url = `${baseURL(exam)}${OG_IMAGE.path}`;
    const security = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': expect.stringContaining("default-src 'self'"),
    };
    const card = await request.get(url);
    expect(card.status()).toBe(200);
    expect(card.headers()).toMatchObject({
      ...security,
      'content-type': 'image/png',
      'cache-control': 'public, max-age=3600',
    });
    const head = await request.head(url);
    expect([head.status(), head.headers()['content-type'], (await head.body()).length]).toEqual([
      200,
      'image/png',
      0,
    ]);
    const cached = await request.get(url, { headers: { 'If-None-Match': card.headers().etag } });
    expect(cached.status()).toBe(304);
    const post = await request.post(url);
    expect(post.status()).toBe(405);
    expect(post.headers()).toMatchObject({ ...security, allow: 'GET, HEAD', 'cache-control': 'no-store' });

    const cspViolations = await watchCsp(page);
    const tags = {
      'og:image': `${config.publicUrl}${OG_IMAGE.path}`,
      'og:image:type': 'image/png',
      'og:image:width': '1200',
      'og:image:height': '630',
      'og:image:alt': ogImageAlt(config),
      'twitter:card': 'summary_large_image',
      'twitter:image': `${config.publicUrl}${OG_IMAGE.path}`,
      'twitter:image:alt': ogImageAlt(config),
    };
    for (const path of ['/', '/guide', `/q/${questions[0].id}`, `/topics/${questions[0].topic}`]) {
      await page.goto(`${baseURL(exam)}${path}`);
      for (const [name, content] of Object.entries(tags))
        await expect(
          page.locator(`meta[property="${name}"], meta[name="${name}"]`),
          `${path} ${name}`,
        ).toHaveAttribute('content', content);
    }
    const size = await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    }, OG_IMAGE.path);
    expect(size).toEqual([1200, 630]);
    expect(await cspViolations()).toEqual([]);
  });
