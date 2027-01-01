import { contentFor, expect, openExam, screenshot, test } from './fixtures';
import { baseURL, exams } from './targets';
import { FORBIDDEN_LEGAL_WORDS, FORBIDDEN_LINK_SUBSTRINGS } from '../src/shared/seo';

for (const exam of exams) {
  test.describe(`${exam} 公開ページと SEO`, () => {
    test('クローラ向け情報を正規 URL で返す @smoke', async ({ request }) => {
      const { publicUrl } = (await contentFor(request, exam)).exam;
      const robots = await request.get(`${baseURL(exam)}/robots.txt`);
      expect(robots.headers()['content-type']).toBe('text/plain; charset=utf-8');
      expect(await robots.text()).toContain(`\nSitemap: ${publicUrl}/sitemap.xml\n`);
      const sitemap = await request.get(`${baseURL(exam)}/sitemap.xml`);
      expect(sitemap.headers()['content-type']).toBe('application/xml; charset=utf-8');
      expect(await sitemap.text()).toContain(`<loc>${publicUrl}/</loc>`);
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
      for (const path of ['/', '/app.js', '/app.css', '/api/content']) {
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
      await page.addInitScript(() => {
        const violations: string[] = [];
        Object.assign(window, { cspViolations: violations });
        document.addEventListener('securitypolicyviolation', (event) =>
          violations.push(`${event.violatedDirective}: ${event.blockedURI}`),
        );
      });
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
      expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= innerWidth)).toBe(true);
      expect(
        await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
      ).toEqual([]);
      await screenshot(page, exam, 'seo-footer', testInfo.project.name);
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
      } finally {
        await context.close();
      }
    });
  });
}
