import type { Page } from '@playwright/test';
import {
  answerCurrent,
  contentFor,
  expect,
  openExam,
  progressFor,
  resetExam,
  screenshot,
  test,
} from './fixtures';
import { baseURL, exams } from './targets';
import { FORBIDDEN_LEGAL_WORDS, FORBIDDEN_LINK_SUBSTRINGS } from '../src/shared/seo';

async function watchCsp(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { cspViolations: violations });
    document.addEventListener('securitypolicyviolation', (event) =>
      violations.push(`${event.violatedDirective}: ${event.blockedURI}`),
    );
  });
  return () => page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}
const fitsWidth = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth);
/** 表示中のリンクと、実際に重なる背景色とのコントラスト比の最小値 */
const minLinkContrast = (page: Page, selector: string): Promise<number> =>
  page.locator(selector).evaluateAll((elements) => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const pixel = (color: string): number[] => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const luminance = ([r, g, b]: number[]): number => {
      const [x, y, z] = [r, g, b].map((value) => {
        const ratio = value / 255;
        return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * x + 0.7152 * y + 0.0722 * z;
    };
    return Math.min(
      ...elements.map((element) => {
        let parent: Element | null = element;
        while (parent && pixel(getComputedStyle(parent).backgroundColor)[3] < 255)
          parent = parent.parentElement;
        const colors = [getComputedStyle(element).color, getComputedStyle(parent!).backgroundColor];
        const [dark, light] = colors.map((color) => luminance(pixel(color))).sort((a, b) => a - b);
        return (light + 0.05) / (dark + 0.05);
      }),
    );
  });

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
      for (const question of questions) {
        expect(xml).toContain(`<loc>${publicUrl}/q/${question.id}</loc>`);
        expect(xml).toContain(`<loc>${publicUrl}/topics/${question.topic}</loc>`);
      }
      expect(xml).not.toContain('/?q=');
      const llms = await request.get(`${baseURL(exam)}/llms.txt`);
      expect(llms.headers()['content-type']).toBe('text/plain; charset=utf-8');
      expect(await llms.text()).toContain(`](${publicUrl}/)`);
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

    test('暗い配色でもリンクのコントラスト比が 4.5 以上になる', async ({ page, request }, testInfo) => {
      const { id, topic } = (await contentFor(request, exam)).questions[0];
      await page.emulateMedia({ colorScheme: 'dark' });
      for (const path of ['/', `/q/${id}`, `/topics/${topic}`]) {
        await page.goto(`${baseURL(exam)}${path}`);
        await expect(page.locator('h1')).toBeVisible();
        const selectors =
          path === '/'
            ? ['.siblings a', '.source a']
            : ['.siblings a', '.breadcrumb a', '.ssr-list a', '.btn.secondary'];
        for (const selector of selectors)
          expect(await minLinkContrast(page, selector), `${path} ${selector}`).toBeGreaterThanOrEqual(4.5);
        await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(17, 24, 39)');
      }
      await screenshot(page, exam, 'ssr-topic-dark', testInfo.project.name);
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
