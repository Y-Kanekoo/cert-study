import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import type { ProgressBackup } from '../src/shared/backup';
import type { Attempt, ExamId, Progress, Session } from '../src/shared/types';
import {
  answerCurrent,
  contentFor,
  currentQuestion,
  expect,
  expectContrast,
  fitsWidth,
  openExam,
  progressFor,
  resetExam,
  screenshot,
  startPractice,
  test,
  watchCsp,
} from './fixtures';
import { baseURL, exams, testToken } from './targets';

async function exportJson(page: Page): Promise<ProgressBackup> {
  const download = page.waitForEvent('download');
  await page.locator('#export').click();
  return JSON.parse(await readFile(await (await download).path(), 'utf8')) as ProgressBackup;
}
/** 確認画面を承諾して復元し、その文言を返す */
async function restoreJson(page: Page, value: unknown): Promise<string> {
  let message = '';
  page.once('dialog', (dialog) => {
    message = dialog.message();
    void dialog.accept();
  });
  await chooseJson(page, JSON.stringify(value));
  await expect(page.getByRole('status')).toContainText('履歴を復元しました');
  return message;
}
async function chooseJson(page: Page, text: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#restore-local').click();
  await (
    await chooser
  ).setFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(text) });
}
const stored = (page: Page, exam: ExamId, name: string): Promise<unknown> =>
  page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key) ?? 'null') as unknown,
    `cert-study:${exam}:${name}`,
  );

for (const exam of exams) {
  test.describe(`${exam} ブックマーク`, () => {
    test('付けたブックマークを保存し、絞り込みと結果画面に反映する @smoke', async ({
      page,
      request,
    }, testInfo) => {
      const content = await contentFor(request, exam);
      await openExam(page, exam);
      await startPractice(page);
      const question = await currentQuestion(page, content);
      const button = page.getByRole('button', { name: 'ブックマーク', exact: true });
      const background = (): Promise<string> =>
        button.evaluate((element) => getComputedStyle(element).backgroundColor);
      for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(button).toHaveAttribute('aria-pressed', 'false');
        expect(await background()).toBe('rgba(0, 0, 0, 0)');
        await button.click();
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(button).toHaveText('ブックマーク');
        expect(await background()).not.toBe('rgba(0, 0, 0, 0)');
        await expect(button).toHaveCSS('color', 'rgb(255, 255, 255)');
        await expectContrast(page, '.bookmark-btn[aria-pressed="true"]', colorScheme);
        if (colorScheme === 'dark') await button.click();
      }
      await screenshot(page, exam, 'practice-bookmark', testInfo.project.name);

      await page.reload();
      await expect(page.locator('#practice-form')).toContainText('ブックマークのみ（1問）');
      await page.locator('[name="bookmarked"]').check();
      await page.getByRole('button', { name: '開始' }).click();
      await expect(page.locator('.question')).toHaveText(question.question);
      await expect(page.locator('.panel > .inline span').first()).toHaveText('1 / 1');
      await expect(button).toHaveAttribute('aria-pressed', 'true');
      await answerCurrent(page, content, 'correct');
      await page.locator('#next').click();
      await expect(page.getByRole('heading', { name: '結果' })).toBeVisible();
      await button.click();
      await expect(button).toHaveAttribute('aria-pressed', 'false');
      await page.locator('#end-run').click();
      await expect(page.locator('#practice-form')).toContainText('ブックマークのみ（0問）');
    });
  });
}

for (const exam of exams) {
  test.describe(`${exam} 履歴の復元`, () => {
    test.beforeEach(async ({ request }) => resetExam(request, exam));

    test('書き出した JSON をリセット後に復元し、不正なファイルは拒否する', async ({
      page,
      request,
    }, testInfo) => {
      const content = await contentFor(request, exam);
      await openExam(page, exam);
      await startPractice(page);
      await page.locator('#bookmark').click();
      const question = await answerCurrent(page, content, 'wrong');
      await expect(page.locator('.feedback')).toBeVisible();
      await page.getByRole('link', { name: '設定' }).click();
      const file = await exportJson(page);
      expect(file).toMatchObject({ schemaVersion: 1, exam, source: 'local', bookmarks: [question.id] });
      const before = await stored(page, exam, 'progress');

      let message = '';
      page.once('dialog', (dialog) => {
        message = dialog.message();
        void dialog.accept();
      });
      await page.locator('#reset').click();
      expect(message).toContain('ブックマーク');
      await expect.poll(() => stored(page, exam, 'progress')).toBeNull();
      expect(await stored(page, exam, 'bookmarks')).toBeNull();

      expect(await restoreJson(page, file)).toContain('解答: 0件 → 1件');
      expect(await stored(page, exam, 'progress')).toEqual(before);
      expect(await stored(page, exam, 'bookmarks')).toEqual([question.id]);

      const other = exams.find((value) => value !== exam);
      for (const text of ['{', JSON.stringify({ ...file, exam: other })]) {
        await chooseJson(page, text);
        await expect(page.getByRole('status')).toContainText('バックアップを復元できません');
        expect(await stored(page, exam, 'progress')).toEqual(before);
      }
      expect(await fitsWidth(page)).toBe(true);
      await page.emulateMedia({ colorScheme: 'dark' });
      await screenshot(page, exam, 'settings-restore-dark', testInfo.project.name);
    });

    test('[RV-1/RV-3] サーバーの書き出しを端末へ復元し、取り込んでも D1 の履歴が増えない', async ({
      page,
      request,
    }) => {
      const content = await contentFor(request, exam);
      const [first, second] = content.questions.filter((item) => item.type === 'mcq');
      const answer = (day: number, rest: Partial<Attempt>): Attempt => ({
        questionId: first.id,
        mode: 'practice',
        correct: true,
        choice: first.answer,
        elapsedMs: 20000,
        createdAt: `2026-10-0${day}T00:00:00.000Z`,
        ...rest,
      });
      const session: Session = {
        kind: 'mock',
        mockId: content.exam.mockExams[0].id,
        startedAt: '2026-10-07T00:00:00.000Z',
        finishedAt: '2026-10-07T01:00:00.000Z',
        total: 2,
        correct: 1,
        scoreRatio: 0.5,
        passed: false,
        detail: { mode: 'mock', questionIds: [first.id, second.id], flaggedIds: [] },
      };
      const seeded = await request.post(`${baseURL(exam)}/api/import`, {
        headers: { Authorization: `Bearer ${testToken}` },
        data: {
          attempts: [
            answer(1, { lowConfidence: true }),
            answer(5, { mode: 'retention', gapDays: 3 }),
            answer(6, { questionId: second.id, choice: second.answer }),
          ],
          sessions: [session],
        },
      });
      expect(seeded.ok()).toBe(true);
      const before = await progressFor(request, exam);

      await openExam(page, exam, true);
      await expect(page.locator('#restore-local')).toBeDisabled();
      const file = await exportJson(page);
      expect(file).toMatchObject({ source: 'server', attempts: before.attempts });

      await openExam(page, exam);
      await page.getByRole('link', { name: '設定' }).click();
      expect(await restoreJson(page, file)).toContain('『自信なし』の記録が含まれない');
      const local = (await stored(page, exam, 'progress')) as Progress;
      expect(local.attempts.map((item) => item.gapDays ?? null)).toEqual([null, 3, null]);
      expect(local.retentionChecks).toEqual(before.retentionChecks);

      const imports: string[] = [];
      page.on('request', (item) => {
        if (item.url().endsWith('/api/import')) imports.push(item.url());
      });
      await page.locator('[name="token"]').fill(testToken);
      await page.getByRole('button', { name: '保存して接続' }).click();
      await expect(page.getByText('現在: サーバー保存')).toBeVisible();
      await page.locator('#import').click();
      await expect(page.getByRole('status')).toContainText('取り込み対象の新しい履歴はありませんでした');
      expect(imports).toEqual([]);
      expect(await stored(page, exam, 'progress')).toBeNull();
      expect(await progressFor(request, exam)).toEqual(before);
      await resetExam(request, exam);
    });
  });
}

for (const exam of exams) {
  test.describe(`${exam} 試験ガイド`, () => {
    test('アプリから開き、制度・進め方・参考情報を広告なしで表示する @smoke', async ({
      page,
      request,
    }, testInfo) => {
      const { exam: config } = await contentFor(request, exam);
      const cspViolations = await watchCsp(page);
      await openExam(page, exam);
      await page.getByRole('link', { name: '設定' }).click();
      await expect(page.locator('a[href="/guide"]')).toHaveText('試験ガイド');
      await page.getByRole('link', { name: 'ホーム' }).click();
      await page.getByRole('link', { name: '試験ガイド', exact: true }).click();
      expect(new URL(page.url()).pathname).toBe('/guide');
      await expect(page.getByRole('heading', { level: 1 })).toContainText('試験ガイド');
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        'href',
        `${config.publicUrl}/guide`,
      );
      const data = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!) as {
        '@graph': { '@type': string }[];
      };
      expect(data['@graph'].map((entry) => entry['@type'])).toEqual(['BreadcrumbList', 'Article']);
      await expect(page.locator('.pr-disclosure, .pr-badge, [rel~="sponsored"]')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: '参考情報' })).toBeVisible();
      await expect(page.getByRole('heading', { name: '参考教材' })).toHaveCount(0);
      await expect(page.locator('main')).not.toContainText('未定');
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        expect(await fitsWidth(page)).toBe(true);
        await screenshot(page, exam, `guide-${colorScheme}`, testInfo.project.name);
      }
      expect(await cspViolations()).toEqual([]);
      await page.getByRole('link', { name: '模擬試験を始める' }).click();
      await expect(page.getByRole('heading', { name: '模擬試験' })).toBeVisible();
    });

    test('/guide/ は 308、ETag の一致は 304 を返す @smoke', async ({ request }) => {
      const moved = await request.get(`${baseURL(exam)}/guide/`, { maxRedirects: 0 });
      expect([moved.status(), moved.headers().location]).toEqual([308, '/guide']);
      const first = await request.get(`${baseURL(exam)}/guide`);
      expect([first.status(), first.headers()['cache-control']]).toEqual([200, 'public, no-cache']);
      const second = await request.get(`${baseURL(exam)}/guide`, {
        headers: { 'If-None-Match': first.headers().etag },
      });
      expect([second.status(), await second.text()]).toEqual([304, '']);
    });
  });
}
