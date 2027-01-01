import {
  answerCurrent,
  contentFor,
  currentQuestion,
  expect,
  openExam,
  screenshot,
  startPractice,
  test,
} from './fixtures';
import { exams } from './targets';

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
