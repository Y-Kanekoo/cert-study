import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeBookmarks, parseRawBookmarks, toggleBookmark } from '../src/client/bookmarks';
import { filterPracticeQuestions } from '../src/shared/filters';
import type { Attempt, Question } from '../src/shared/types';
import { ClientPage } from './client-page';
import fixtures from './fixtures/fe.json';

const KEY = 'cert-study:fe:bookmarks';
const base = fixtures[0] as Question;
const bank = ['a', 'b', 'c'].map((id): Question => ({
  ...base,
  id,
  question: `問題${id}`,
  difficulty: id === 'c' ? 3 : 1,
}));
const pressed = (page: ClientPage, id: string): string | undefined =>
  new RegExp(`data-bookmark="${id}" aria-pressed="([a-z]+)">ブックマーク</button>`).exec(page.html)?.[1];

afterEach(() => vi.unstubAllGlobals());

describe('ブックマークの純関数', () => {
  it.each<[string, string | null, string[]]>([
    ['未保存', null, []],
    ['空文字', '', []],
    ['壊れた JSON', '["a"', []],
    ['配列でない値', '{"a":1}', []],
    ['null', 'null', []],
    ['文字列以外の要素', '["a",1,null,["b"],{"c":1}]', ['a']],
    ['重複', '["b","a","b"]', ['b', 'a']],
    ['使えない文字と長さ', `["a b","<img>","","${'x'.repeat(65)}","${'x'.repeat(64)}"]`, ['x'.repeat(64)]],
    ['継承プロパティの名前', '["__proto__","constructor","prototype","a"]', ['a']],
    ['公開を終えた問題', '["a","retired-1"]', ['a', 'retired-1']],
  ])('%s を例外なしで読む', (_, raw, expected) => {
    expect(parseRawBookmarks(raw)).toEqual(expected);
  });
  it('件数と絞り込みには公開中の問題だけを使う', () => {
    expect([...activeBookmarks(['a', 'retired-1', 'b'], new Set(['a', 'b', 'c']))]).toEqual(['a', 'b']);
  });
  it('付け外ししても、公開を終えた問題の ID と順序を残す', () => {
    const valid = new Set(['a', 'b']);
    const stored = ['retired-1', 'a'];
    expect(toggleBookmark(stored, 'b', valid)).toEqual(['retired-1', 'a', 'b']);
    expect(toggleBookmark(stored, 'a', valid)).toEqual(['retired-1']);
    expect(toggleBookmark(stored, 'retired-1', valid)).toEqual(stored);
    expect(toggleBookmark(stored, 'unknown', valid)).toEqual(stored);
    expect(stored).toEqual(['retired-1', 'a']);
  });
  it('ほかの条件と組み合わせて絞り込む', () => {
    const attempts: Attempt[] = [
      {
        questionId: 'a',
        mode: 'practice',
        correct: false,
        elapsedMs: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const ids = (filters: Parameters<typeof filterPracticeQuestions>[2]): string[] =>
      filterPracticeQuestions(bank, attempts, filters, '2026-12-02T00:00:00.000Z').map((item) => item.id);
    const bookmarkedIds = new Set(['a', 'c']);
    expect(ids({ bookmarkedOnly: true, bookmarkedIds })).toEqual(['a', 'c']);
    expect(ids({ bookmarkedOnly: true, bookmarkedIds, difficulty: 3 })).toEqual(['c']);
    expect(ids({ bookmarkedOnly: true, bookmarkedIds, wrongOnly: true })).toEqual(['a']);
    expect(ids({ bookmarkedOnly: true, bookmarkedIds, unansweredOnly: true })).toEqual(['c']);
    expect(ids({ bookmarkedOnly: true })).toEqual([]);
    expect(ids({ bookmarkedIds })).toEqual(['a', 'b', 'c']);
  });
});

describe('画面のブックマーク', () => {
  const start = async (stored?: string[], values: Record<string, string> = {}): Promise<ClientPage> => {
    const page = new ClientPage('#practice', bank);
    if (stored) page.storage.set(KEY, JSON.stringify(stored));
    await page.load();
    page.submit('#practice-form', { count: '10', ...values });
    return page;
  };
  const shown = (page: ClientPage): string => /data-bookmark="([^"]*)"/.exec(page.html)![1];

  it('ボタンの文言を変えず aria-pressed だけを切り替え、画面を描き直さない', async () => {
    const page = await start();
    const id = shown(page);
    expect(pressed(page, id)).toBe('false');
    const { renders } = page;
    page.click(`[data-bookmark="${id}"]`);
    expect([pressed(page, id), page.json('bookmarks')]).toEqual(['true', [id]]);
    page.click(`[data-bookmark="${id}"]`);
    expect([pressed(page, id), page.json('bookmarks')]).toEqual(['false', []]);
    expect(page.renders).toBe(renders);
  });
  it('「ブックマークのみ」で対象だけを出題し、件数には公開中の問題だけを数える', async () => {
    const page = new ClientPage('#practice', bank);
    page.storage.set(KEY, JSON.stringify(['retired-1', 'b']));
    await page.load();
    expect(page.html).toContain('name="bookmarked">ブックマークのみ（1問）</label>');
    page.submit('#practice-form', { count: '10', bookmarked: 'on' });
    expect(page.html).toContain('<span>1 / 1</span>');
    expect(page.html).toContain('問題b');
  });
  it('対象がなければ出題せずに知らせる', async () => {
    const page = await start([], { bookmarked: 'on' });
    expect(page.alert).toHaveBeenCalledWith('出題できる問題がありません');
    expect(page.html).toContain('id="practice-form"');
  });
  it('結果画面でも付け外しできる', async () => {
    const page = await start(['b'], { bookmarked: 'on' });
    page.click(`[data-choice="${base.answer}"]`);
    await vi.waitFor(() => expect(page.progress?.attempts).toHaveLength(1));
    page.click('#next');
    await vi.waitFor(() => expect(page.html).toContain('<h2>結果</h2>'));
    expect(pressed(page, 'b')).toBe('true');
    page.click('[data-bookmark="b"]');
    expect(pressed(page, 'b')).toBe('false');
    page.click('#end-run');
    expect(page.html).toContain('ブックマークのみ（0問）');
  });
  it('別のタブでの変更を上書きせず、ボタンにも反映する', async () => {
    const page = await start();
    const id = shown(page);
    const other = bank.find((item) => item.id !== id)!.id;
    // 通知が届く前に押しても、直前に読み直した値へ追加する。
    page.storage.set(KEY, JSON.stringify(['retired-1', other]));
    page.click(`[data-bookmark="${id}"]`);
    expect(page.json('bookmarks')).toEqual(['retired-1', other, id]);
    page.storeFromOtherTab(KEY, JSON.stringify([other]));
    expect(pressed(page, id)).toBe('false');
  });
  it('保存できないときは状態を変えず、入力を消さずに知らせる', async () => {
    const page = await start();
    const id = shown(page);
    const { renders } = page;
    page.onSetItem = () => {
      throw new DOMException('容量超過', 'QuotaExceededError');
    };
    page.click(`[data-bookmark="${id}"]`);
    expect([pressed(page, id), page.json('bookmarks')]).toEqual(['false', null]);
    expect(page.banner).toContain('ブックマークを保存できませんでした');
    expect(page.html.match(/role="status"/g)).toHaveLength(1);
    expect(page.renders).toBe(renders);
  });
  it('リセットの確認文にブックマークを含め、承諾した場合だけ消す', async () => {
    const page = new ClientPage('#settings', bank);
    page.storage.set(KEY, '["a"]');
    await page.load();
    page.confirm.mockReturnValueOnce(false);
    page.click('#reset');
    expect(page.confirm).toHaveBeenCalledWith('すべての学習履歴とブックマークを削除します。よろしいですか？');
    expect(page.json('bookmarks')).toEqual(['a']);
    page.click('#reset');
    await vi.waitFor(() => expect(page.json('bookmarks')).toBeNull());
  });
  it('押した状態の配色を .btn.secondary より後に定義する', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('src/client/app.css', 'utf8');
    const position = css.search(/^\.bookmark-btn\[aria-pressed='true'\] \{/m);
    expect(position).toBeGreaterThan(css.indexOf('\n.btn.secondary {'));
  });
});
