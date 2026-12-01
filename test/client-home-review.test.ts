import { afterEach, describe, expect, it, vi } from 'vitest';
import exam from '../content/fe/exam.json';
import syllabus from '../content/fe/syllabus.json';
import fixtures from './fixtures/fe.json';
import { updateSrs } from '../src/shared/sm2';
import { emptyProgress } from '../src/shared/types';

const at = new Date('2026-12-01T12:00:00+09:00');
const catalogCases = [
  { label: '全件収録', catalog: ['q-kept', 'q-removed'], dueCount: 2 },
  { label: '1件除外', catalog: ['q-kept'], dueCount: 1 },
  { label: '別ID差替', catalog: ['q-kept', 'q-replacement'], dueCount: 1 },
  { label: '空一覧', catalog: [], dueCount: 0 },
];
const timingCases = [
  { label: '期限の1秒前', dueAt: '2026-12-01T03:00:01.000Z', isDue: false },
  { label: '期限と同時', dueAt: '2026-12-01T03:00:00.000Z', isDue: true },
  { label: '期限の1秒後', dueAt: '2026-12-01T02:59:59.000Z', isDue: true },
];
const historyIds = ['q-kept', 'q-removed'];
const cases = [
  ...catalogCases.flatMap(({ label, catalog, dueCount }) => [
    ...timingCases.map((timing) => ({
      label: `${label}・${timing.label}`,
      catalog,
      history: historyIds,
      dueAt: timing.dueAt,
      expected: timing.isDue ? dueCount : 0,
    })),
    { label: `${label}・空履歴`, catalog, history: [], dueAt: at.toISOString(), expected: 0 },
  ]),
  {
    label: '収録外のみ期限済み',
    catalog: ['q-kept'],
    history: ['q-removed'],
    dueAt: at.toISOString(),
    expected: 0,
  },
  {
    label: '収録内のみ期限済み',
    catalog: ['q-kept'],
    history: ['q-kept'],
    dueAt: at.toISOString(),
    expected: 1,
  },
];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([
  { label: '端末保存', server: false },
  { label: '模擬API', server: true },
])('$label のホームと復習', ({ server }) => {
  it.each(cases)('$label', async ({ catalog, history, dueAt, expected }) => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
    const questions = catalog.map((id) => ({ ...fixtures[0], id, question: id }));
    const progress = emptyProgress();
    progress.srs = history.map((id) => ({
      ...updateSrs(undefined, id, 5, '2026-11-30T03:00:00.000Z'),
      dueAt,
    }));

    const root = { innerHTML: '', textContent: '' };
    const location = { hash: '#home' };
    let hashChange: (() => void) | undefined;
    let startReview: (() => void) | undefined;
    vi.stubGlobal('document', {
      getElementById: () => root,
      querySelector: (selector: string) =>
        selector === '#start-review'
          ? {
              addEventListener: (type: string, listener: () => void) => {
                if (type === 'click') startReview = listener;
              },
            }
          : null,
      querySelectorAll: () => [],
    });
    vi.stubGlobal('location', location);
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'hashchange') hashChange = listener;
      },
    });
    const storage = new Map(
      server
        ? [['cert-study:fe:token', 'test-token']]
        : [['cert-study:fe:progress', JSON.stringify(progress)]],
    );
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null });
    const fetch = vi.fn(async (path: string) => {
      if (path === '/api/content') return Response.json({ exam, syllabus, questions });
      if (server && path === '/api/auth/check') return Response.json({ ok: true });
      if (server && path === '/api/progress') return Response.json(progress);
      throw new Error(`想定外の通信: ${path}`);
    });
    vi.stubGlobal('fetch', fetch);

    await import('../src/client/app');
    await vi.waitFor(() => expect(hashChange).toBeDefined());
    expect(root.innerHTML).toContain(`今日の復習</span><strong>${expected}問</strong>`);

    location.hash = '#review';
    hashChange?.();
    expect(root.innerHTML).toContain(`期限が来た問題: ${expected}問`);
    expect(root.innerHTML).toMatch(expected ? /id="start-review"\s*>/ : /id="start-review" disabled>/);
    if (expected) {
      expect(startReview).toBeDefined();
      startReview?.();
      expect(root.innerHTML).toContain(`<span>1 / ${expected}</span>`);
      expect(root.innerHTML).toContain('<p class="question">q-kept</p>');
    }
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(
      server ? ['/api/content', '/api/auth/check', '/api/progress'] : ['/api/content'],
    );
  });
});
