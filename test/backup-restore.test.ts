import { afterEach, describe, expect, it, vi } from 'vitest';
import { createD1 } from '../e2e/d1';
import { writeAll } from '../src/client/restore';
import {
  RESTORE_LIMITS,
  RestoreError,
  diffProgressForImport,
  parseBackup,
  planRestore,
  rehydrateRetentionGapDays,
  type ProgressBackup,
  type RestoreContext,
} from '../src/shared/backup';
import { applyAttempts } from '../src/shared/study';
import { normalizeIso, parseStrictIsoTimestamp } from '../src/shared/validation';
import {
  emptyProgress,
  type Attempt,
  type Progress,
  type Question,
  type Session,
  type Syllabus,
} from '../src/shared/types';
import fixtures from './fixtures/fe.json';
import config from '../content/fe/exam.json';
import syllabus from '../content/fe/syllabus.json';
import { ClientPage } from './client-page';

const questions = fixtures as Question[];
const [first, second] = questions;
const NOW = Date.parse('2027-01-02T00:00:00.000Z');
const context: RestoreContext = { exam: 'fe', questions, mockExams: config.mockExams, nowMs: NOW };
const day = (index: number): string => new Date(Date.UTC(2026, 9, 1 + index)).toISOString();
const attempt = (overrides: Partial<Attempt> = {}): Attempt => ({
  questionId: first.id,
  mode: 'practice',
  correct: true,
  choice: first.answer,
  selfScore: null,
  lowConfidence: false,
  gapDays: null,
  elapsedMs: 20000,
  createdAt: day(0),
  ...overrides,
});
const session = (overrides: Partial<Session> = {}): Session => ({
  kind: 'mock',
  mockId: 'fe-A-mini',
  startedAt: day(0),
  finishedAt: day(1),
  total: 2,
  correct: 1,
  scoreRatio: 0.5,
  passed: false,
  detail: { mode: 'mock', questionIds: [first.id, second.id], flaggedIds: [] },
  ...overrides,
});
const progressOf = (attempts: Attempt[], sessions: Session[] = []): Progress => {
  const progress = { ...emptyProgress(), sessions };
  applyAttempts(progress, attempts);
  return progress;
};
const backupOf = (attempts: Attempt[], rest: Partial<ProgressBackup> = {}): ProgressBackup => ({
  schemaVersion: 1,
  exam: 'fe',
  source: 'local',
  ...progressOf(attempts),
  ...rest,
});
/** /api/progress の応答と同じ形にする（間隔と自信なしは D1 の解答に残らない） */
const asServer = (progress: Progress): Progress => ({
  ...progress,
  attempts: progress.attempts.map((item, index) => ({
    ...item,
    id: index + 1,
    gapDays: undefined,
    lowConfidence: undefined,
  })),
  sessions: progress.sessions.map((item, index) => ({ id: index + 1, ...item })),
});
const parse = (value: unknown) => parseBackup(JSON.stringify(value), context);
const current = (progress = emptyProgress(), bookmarks: string[] = []) => ({ progress, bookmarks });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('日時の検証と正規化', () => {
  it.each([
    ['2026-10-01T09:00:00+09:00', '2026-10-01T00:00:00.000Z'],
    ['2026-10-01T00:00:00Z', '2026-10-01T00:00:00.000Z'],
    ['2026-10-01T00:00:00.5Z', '2026-10-01T00:00:00.500Z'],
    ['2028-02-29T23:59:59-00:30', '2028-03-01T00:29:59.000Z'],
    ['1970-01-01T00:00:00Z', '1970-01-01T00:00:00.000Z'],
  ])('%s を UTC にそろえる', (value, expected) => {
    expect(parseStrictIsoTimestamp(value, Date.parse('2028-03-01T00:00:00Z'))).toBe(expected);
  });
  it.each([
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-10-01T24:00:00Z',
    '2026-10-01T00:60:00Z',
    '2026-10-01T00:00:00+24:00',
    '2026-10-01T00:00:00',
    '2026-10-01',
    '1969-12-31T23:59:59Z',
    '9999-12-31T00:00:00Z',
    '+275760-09-13T00:00:00Z',
    '2026-10-01T00:00:00Z ',
    '',
    0,
    null,
    ['2026-10-01T00:00:00Z'],
  ])('%j を拒否する', (value) => {
    expect(parseStrictIsoTimestamp(value, NOW)).toBeNull();
  });
  it('24 時間先までは時計のずれとして受け付ける', () => {
    expect(parseStrictIsoTimestamp('2027-01-03T00:00:00.000Z', NOW)).not.toBeNull();
    expect(parseStrictIsoTimestamp('2027-01-03T00:00:00.001Z', NOW)).toBeNull();
  });
  it('[G3] 比較用の正規化は未来の日時を拒否せず、読めない値をそのまま返す', () => {
    expect(normalizeIso('2099-01-01T09:00:00+09:00')).toBe('2099-01-01T00:00:00.000Z');
    for (const value of ['', 'いつか', '2026-02-30T00:00:00Z', '+275760-09-13T00:00:00Z'])
      expect(normalizeIso(value)).toBe(value);
  });
});

describe('定着チェックの間隔の補完', () => {
  const check = (gapDays: number, createdAt = day(3)) => ({
    questionId: first.id,
    gapDays,
    correct: true,
    createdAt,
  });
  const retention = (overrides: Partial<Attempt> = {}): Attempt =>
    attempt({ mode: 'retention', gapDays: undefined, createdAt: day(3), ...overrides });
  it('UTC にそろえた日時で照合し、1 対 1 で割り当てる', () => {
    const local = '2026-10-04T09:00:00+09:00';
    const result = rehydrateRetentionGapDays([retention(), retention()], [check(14, local), check(30)]);
    expect(result.map((item) => item.gapDays)).toEqual([14, 30]);
  });
  it('すでに間隔を持つ解答の分を先に除く', () => {
    const result = rehydrateRetentionGapDays([retention(), retention({ gapDays: 7 })], [check(7), check(30)]);
    expect(result.map((item) => item.gapDays)).toEqual([30, 7]);
  });
  it('対応がなくても例外を投げず、入力も変更しない', () => {
    const items = [retention(), attempt()];
    expect(rehydrateRetentionGapDays(items, [check(7, day(9))])).toEqual(items);
    expect(items[0].gapDays).toBeUndefined();
  });
});

describe('形式の検証（全件拒否）', () => {
  const bad = (value: Partial<Record<keyof Attempt, unknown>>) => ({
    ...backupOf([]),
    attempts: [attempt(), { ...attempt(), ...value }],
  });
  const badSession = (value: Partial<Record<keyof Session, unknown>>) => ({
    ...backupOf([]),
    sessions: [{ ...session(), ...value }],
  });
  const nest = (depth: number): unknown => (depth ? { a: nest(depth - 1) } : 1);
  it.each<[string, unknown]>([
    ['配列', []],
    ['null', null],
    ['文字列', 'x'],
    ['空のオブジェクト', {}],
    ['版 2', backupOf([], { schemaVersion: 2 as 1 })],
    ['版が文字列', { ...backupOf([]), schemaVersion: '1' }],
    ['版が null', { ...backupOf([]), schemaVersion: null }],
    ['別の試験', backupOf([], { exam: 'ap' })],
    ['解答が配列でない', { ...backupOf([]), attempts: {} }],
    ['セッションがない', { ...backupOf([]), sessions: undefined }],
    ['定着チェックが null', { ...backupOf([]), retentionChecks: null }],
    ['ブックマークが配列でない', { ...backupOf([]), bookmarks: 'a' }],
    ['解答が null', { ...backupOf([]), attempts: [null] }],
    ['空の問題 ID', bad({ questionId: '' })],
    ['未知のモード', bad({ mode: 'exam' })],
    ['配列のモード', bad({ mode: ['practice'] })],
    ['文字列の正誤', bad({ correct: 'true' })],
    ['null（NaN）の時間', bad({ elapsedMs: NaN })],
    ['負の時間', bad({ elapsedMs: -1 })],
    ['長すぎる時間', bad({ elapsedMs: 86400001 })],
    ['範囲外の選択', bad({ choice: 32 })],
    ['小数の選択', bad({ choice: 0.5 })],
    ['範囲外の自己採点', bad({ selfScore: 3 })],
    ['自信なしが数値', bad({ lowConfidence: 1 })],
    ['架空の日付', bad({ createdAt: '2026-02-30T00:00:00Z' })],
    ['遠い未来', bad({ createdAt: '9999-12-31T00:00:00Z' })],
    ['練習なのに間隔がある', bad({ gapDays: 7 })],
    ['不正な間隔', bad({ mode: 'retention', gapDays: 5 })],
    ['間隔を補えない定着チェック', bad({ mode: 'retention', gapDays: undefined })],
    ['不正なセッション種別', badSession({ kind: 'exam' })],
    ['数値の模擬 ID', badSession({ mockId: 1 })],
    ['架空の開始日時', badSession({ startedAt: '2026-02-30T00:00:00Z' })],
    ['遠い未来の終了日時', badSession({ finishedAt: '9999-12-31T00:00:00Z' })],
    ['正解数が総数を超える', badSession({ correct: 3 })],
    ['得点率の不一致', badSession({ scoreRatio: 0.51 })],
    ['合否が文字列', badSession({ passed: 'yes' })],
    ['詳細が配列', badSession({ detail: [] })],
    ['詳細が深い', badSession({ detail: nest(5) })],
    ['詳細が大きい', badSession({ detail: { memo: 'あ'.repeat(5500) } })],
    ['不正な定着チェック', { ...backupOf([]), retentionChecks: [{ questionId: 'x', gapDays: 4 }] }],
    ['使えないブックマーク', backupOf([], { bookmarks: ['<img>'] })],
    ['継承プロパティ名のブックマーク', backupOf([], { bookmarks: ['__proto__'] })],
    ['深すぎる入れ子', { ...backupOf([]), extra: nest(8) }],
  ])('%s を拒否する', (_, value) => {
    expect(() => parse(value)).toThrow(RestoreError);
  });
  it.each([
    ['壊れた JSON', '{"attempts":['],
    ['空のファイル', ''],
    ['__proto__ のキー', '{"attempts":[],"sessions":[],"__proto__":{"polluted":true}}'],
    [
      '詳細の奥の constructor',
      JSON.stringify(backupOf([], { sessions: [session()] })).replace(
        '"flaggedIds":[]',
        '"x":{"constructor":{"prototype":{"polluted":true}}}',
      ),
    ],
    ['極端な入れ子', `{"attempts":[],"sessions":[],"x":${'['.repeat(1e5)}${']'.repeat(1e5)}}`],
  ])('%s を拒否し、Object.prototype を汚さない', (_, text) => {
    expect(() => parseBackup(text, context)).toThrow(RestoreError);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it('深さの上限ちょうどの詳細は受け付ける', () => {
    expect(parse(backupOf([], { sessions: [session({ detail: nest(4) as never })] })).sessions).toHaveLength(
      1,
    );
  });
  it('取り込み API の上限を超える 5,500 件を復元し、復元の上限を超えたら拒否する', () => {
    const many = (count: number): Attempt[] =>
      Array.from({ length: count }, (_, index) =>
        attempt({ createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString() }),
      );
    const raw = (attempts: Attempt[], sessions: Session[] = []) => ({ attempts, sessions });
    const plan = planRestore(parse(raw(many(5500))), 'replace', current());
    expect(plan.progress.attempts).toHaveLength(5500);
    expect(plan.progress.srs[0].intervalDays).toBe(36500);
    expect(parse(raw(many(RESTORE_LIMITS.attempts))).attempts).toHaveLength(50000);
    expect(() => parse(raw(many(RESTORE_LIMITS.attempts + 1)))).toThrow('50,000件');
    expect(() => parse(raw([], Array<Session>(10001).fill(session())))).toThrow('10,000件');
    expect(() =>
      parse({ ...raw([]), bookmarks: Array.from({ length: 5001 }, (_, index) => `q${index}`) }),
    ).toThrow('5,000件');
  });
});

describe('現在の問題との照合と再計算', () => {
  it('[RV-1] サーバー保存の書き出しから間隔を補い、復習状態を作り直す', () => {
    const local = progressOf(
      [
        attempt(),
        attempt({ mode: 'retention', gapDays: 3, createdAt: day(4) }),
        attempt({ questionId: second.id, choice: second.answer, createdAt: day(5) }),
      ],
      [session()],
    );
    for (const value of [
      { schemaVersion: 1, exam: 'fe', source: 'server', ...asServer(local) },
      // 付加情報のない旧形式でも、数値の id と「自信なし」の欠落から見分ける。
      asServer(local),
    ]) {
      const data = parse(value);
      expect(data.serverOrigin).toBe(true);
      const { progress } = planRestore(data, 'replace', current());
      expect(progress.attempts.map((item) => item.gapDays ?? null)).toEqual([null, 3, null]);
      expect(progress.srs).toEqual(local.srs);
      expect(progress.retentionChecks).toEqual(local.retentionChecks);
      expect(JSON.stringify(progress)).not.toMatch(/"id":/);
    }
    expect(parse(backupOf(local.attempts)).serverOrigin).toBe(false);
  });
  it('[RV-2] 公開終了・正答修正・未知の模擬とブックマークだけを除き、内訳を返す', () => {
    const wrong = attempt({ choice: ((first.answer ?? 0) + 1) % 4, correct: true, createdAt: day(1) });
    const retired = attempt({
      questionId: 'retired',
      mode: 'retention',
      gapDays: undefined,
      createdAt: day(2),
    });
    const data = parse({
      ...emptyProgress(),
      attempts: [attempt(), wrong, retired, attempt({ questionId: 'gone', createdAt: day(3) })],
      sessions: [session(), session({ mockId: 'old-mock' }), session({ kind: 'practice', mockId: null })],
      bookmarks: [first.id, 'retired', first.id],
    });
    expect(data.skipped).toEqual({
      unknownQuestionAttempts: 2,
      answerMismatchAttempts: 1,
      unknownMockSessions: 1,
      unknownBookmarks: 1,
    });
    expect(data.attempts).toEqual([attempt()]);
    expect(data.sessions).toHaveLength(2);
    expect(data.bookmarks).toEqual([first.id]);
  });
  it('改ざんされた復習状態と余分な項目を使わない', () => {
    const value = backupOf([attempt()], { sessions: [session()] });
    value.srs[0] = { ...value.srs[0], ease: 999, intervalDays: 99999, dueAt: 'x' };
    Object.assign(value.attempts[0], { id: 7, extra: '余分' });
    Object.assign(value.sessions[0], { id: 9, extra: '余分' });
    const { progress } = planRestore(parse(value), 'replace', current());
    expect(progress).toEqual(progressOf([attempt()], [session()]));
  });
  it('時差表記の違いを同じ時刻として並べ、統合時に重複を除く', () => {
    const earlier = attempt({ createdAt: '2026-10-02T08:00:00+09:00', correct: false, choice: null });
    const later = attempt({ createdAt: '2026-10-02T00:00:00Z' });
    const { progress } = planRestore(parse(backupOf([later, earlier])), 'replace', current());
    expect(progress.attempts.map((item) => item.createdAt)).toEqual([
      '2026-10-01T23:00:00.000Z',
      '2026-10-02T00:00:00.000Z',
    ]);
    expect(progress.srs[0]).toMatchObject({ lastResult: true, lapses: 1 });
    const merged = planRestore(parse(backupOf([later, earlier])), 'merge', current(progress));
    expect(merged.addedAttempts).toBe(0);
    expect(merged.progress).toEqual(progress);
  });
  it('統合では両方の履歴から復習状態を作り、非公開を含む現在のブックマークを残す', () => {
    const existing = [attempt({ lowConfidence: true }), attempt({ createdAt: day(9) })];
    const added = attempt({ createdAt: day(5), correct: false, choice: null });
    const data = parse(
      backupOf([attempt({ lowConfidence: undefined }), added], {
        sessions: [session(), session({ startedAt: day(2), finishedAt: day(3) })],
        bookmarks: [second.id],
      }),
    );
    const plan = planRestore(
      data,
      'merge',
      current(progressOf(existing, [session()]), ['retired', second.id]),
    );
    const expected = [existing[0], added, existing[1]];
    expect(plan.addedAttempts).toBe(1);
    expect(plan.progress.srs).toEqual(progressOf(expected).srs);
    expect(plan.progress.attempts[0].lowConfidence).toBe(true);
    expect(plan.progress.sessions).toHaveLength(2);
    expect(plan.bookmarks).toEqual(['retired', second.id]);
  });
  it('[G3] 時計がずれた端末の記録と読めない日時の記録を、統合で失わない', () => {
    const skewed = ['2099-01-01T00:00:00.000Z', '2099-01-02T00:00:00.000Z', 'いつか', '不明'];
    const progress = { ...emptyProgress(), attempts: skewed.map((createdAt) => attempt({ createdAt })) };
    const plan = planRestore(parse(backupOf([attempt()])), 'merge', current(progress));
    expect(plan.progress.attempts.map((item) => item.createdAt).sort()).toEqual([...skewed, day(0)].sort());
    const diff = diffProgressForImport(progress, { ...emptyProgress(), attempts: [progress.attempts[0]] });
    expect(diff.attempts.map((item) => item.createdAt)).toEqual(skewed.slice(1));
  });
  it('統合後の件数が上限を超えるなら拒否する', () => {
    const many = Array.from({ length: RESTORE_LIMITS.attempts }, (_, index) => attempt({ elapsedMs: index }));
    const plan = () =>
      planRestore(
        parse(backupOf([attempt({ createdAt: day(1) })])),
        'merge',
        current({ ...emptyProgress(), attempts: many }),
      );
    expect(plan).toThrow('統合後の解答が上限');
  });
  it('旧形式のファイルでは現在のブックマークを変えない', () => {
    const data = parse({ ...emptyProgress() });
    expect(planRestore(data, 'replace', current(undefined, ['a'])).bookmarks).toBeUndefined();
    expect(planRestore(data, 'merge', current(undefined, ['a'])).bookmarks).toBeUndefined();
  });
  it('取り込みの差分は件数で比べ、同じ記録が複数あれば足りない分だけ返す', () => {
    const local = progressOf([attempt(), attempt(), attempt(), attempt({ createdAt: day(1) })], [session()]);
    const server = {
      ...emptyProgress(),
      attempts: [attempt({ id: 1, createdAt: '2026-10-01T09:00:00+09:00' })],
    };
    expect(diffProgressForImport(local, server)).toMatchObject({
      attempts: [attempt(), attempt(), attempt({ createdAt: day(1) })],
      sessions: [session()],
      skippedAttempts: 1,
      skippedSessions: 0,
    });
  });
});

describe('保存の巻き戻し', () => {
  const storage = (initial: Record<string, string>, failAt: number) => {
    const values = new Map(Object.entries(initial));
    let calls = 0;
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
      setItem: (key: string, value: string) => {
        if (++calls === failAt) throw new DOMException('容量超過', 'QuotaExceededError');
        values.set(key, value);
      },
    };
  };
  it.each([
    [{ p: '旧', b: '旧' }, 1],
    [{ p: '旧', b: '旧' }, 2],
    [{}, 2],
    [{ b: '旧' }, 2],
  ])('%j で %i 回目の書き込みが失敗したら両方を元に戻す', (initial, failAt) => {
    const target = storage(initial as Record<string, string>, failAt);
    const write = () =>
      writeAll(target, [
        ['p', '新'],
        ['b', '新'],
      ]);
    expect(write).toThrow('履歴は復元前のままです');
    expect(Object.fromEntries(target.values)).toEqual(initial);
  });
});

describe('設定画面からの復元と取り込み', () => {
  const PROGRESS = 'cert-study:fe:progress';
  const BOOKMARKS = 'cert-study:fe:bookmarks';
  const open = async (stored?: Progress, bookmarks?: string[], token = false): Promise<ClientPage> => {
    const page = new ClientPage('#settings');
    if (stored) page.storage.set(PROGRESS, JSON.stringify(stored));
    if (bookmarks) page.storage.set(BOOKMARKS, JSON.stringify(bookmarks));
    if (token) page.storage.set('cert-study:fe:token', 'test-token');
    return page;
  };
  const choose = (page: ClientPage, value: unknown, mode = 'replace', size = 1): void => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    page.element('#restore-mode').value = mode;
    page.element('#restore-file').files = [{ size, text: async () => text }];
    page.fire('#restore-file', 'change');
  };
  const exported = async (page: ClientPage): Promise<ProgressBackup> => {
    page.click('#export');
    return JSON.parse(await page.downloads.at(-1)!.text()) as ProgressBackup;
  };
  /** 本物の Worker とメモリ内 D1 */
  const startServer = async () => {
    vi.resetModules();
    vi.stubGlobal('__EXAM__', 'fe');
    vi.stubGlobal('__CONTENT__', { exam: config, syllabus: syllabus as Syllabus, questions });
    const { handleRequest } = await import('../src/worker/index');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('test-token'));
    const env = { DB: createD1(), TOKEN_SHA256: Buffer.from(digest).toString('hex') };
    return (path: string, method = 'GET', body?: unknown): Promise<Response> =>
      handleRequest(
        new Request(`https://study.example${path}`, {
          method,
          headers: { Authorization: 'Bearer test-token' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env,
      );
  };

  it('書き出したファイルを件数の確認後に復元する', async () => {
    const source = await (await open(progressOf([attempt()], [session()]), ['retired', first.id])).load();
    const file = await exported(source);
    expect(file).toMatchObject({ schemaVersion: 1, exam: 'fe', source: 'local' });
    expect(file.bookmarks).toEqual(['retired', first.id]);

    const page = await (await open()).load();
    choose(page, file);
    await vi.waitFor(() => expect(page.banner).toContain('履歴を復元しました（解答 1件）'));
    expect(page.confirm).toHaveBeenCalledWith(
      'ローカル履歴を上書き復元します。\n解答: 0件 → 1件 / セッション: 0件 → 1件 / ブックマーク: 0件 → 1件\n公開終了・更新済みの問題に紐づく記録を除外しました（ブックマーク 1件）。',
    );
    expect(page.progress).toEqual(source.progress);
    expect(page.json('bookmarks')).toEqual([first.id]);
  });
  it('取り消した場合と、0 件の旧形式で上書きする場合に件数を示す', async () => {
    const stored = progressOf([attempt()]);
    const page = await (await open(stored)).load();
    page.confirm.mockReturnValue(false);
    choose(page, emptyProgress());
    await vi.waitFor(() => expect(page.confirm).toHaveBeenCalled());
    expect(page.confirm.mock.calls[0][0]).toContain('解答: 1件 → 0件');
    choose(page, backupOf([attempt({ createdAt: day(1) })]), 'merge');
    await vi.waitFor(() => expect(page.confirm).toHaveBeenCalledTimes(2));
    expect(page.confirm.mock.calls[1][0]).toContain('解答: 1件 → 2件（新規 +1件）');
    expect(page.progress).toEqual(stored);
  });
  it.each<[string, unknown, number]>([
    ['壊れた JSON', '{', 1],
    ['別の試験', backupOf([], { exam: 'ap' }), 1],
    ['10 MiB を超えるファイル', backupOf([]), RESTORE_LIMITS.bytes + 1],
  ])('%s を拒否し、現在の履歴を変えない', async (_, value, size) => {
    const stored = progressOf([attempt()]);
    const page = await (await open(stored, [first.id])).load();
    choose(page, value, 'replace', size);
    await vi.waitFor(() => expect(page.banner).toContain('バックアップを復元できません'));
    expect(page.confirm).not.toHaveBeenCalled();
    expect([page.progress, page.json('bookmarks')]).toEqual([stored, [first.id]]);
  });
  it('ブックマークの保存だけが失敗しても、保存値と画面の両方を復元前に保つ', async () => {
    const stored = progressOf([attempt()]);
    const page = await (await open(stored, [second.id])).load();
    let writes = 0;
    page.onSetItem = (key) => {
      if (key === BOOKMARKS && ++writes === 1) throw new DOMException('容量超過', 'QuotaExceededError');
    };
    choose(page, backupOf([attempt(), attempt({ createdAt: day(1) })], { bookmarks: [first.id] }));
    await vi.waitFor(() => expect(page.banner).toContain('履歴は復元前のままです'));
    expect([page.progress, page.json('bookmarks')]).toEqual([stored, [second.id]]);
    expect((await exported(page)).attempts).toHaveLength(1);
  });
  it('読み込み中にサーバーへ接続したら中止する', async () => {
    const stored = progressOf([attempt()]);
    const page = await (await open(stored)).load();
    let finish: (text: string) => void = () => undefined;
    page.element('#restore-file').files = [
      { size: 1, text: () => new Promise<string>((resolve) => (finish = resolve)) },
    ];
    page.fire('#restore-file', 'change');
    page.respond = () => Response.json(emptyProgress());
    page.submit('#token-form', { token: 'test-token' });
    await vi.waitFor(() => expect(page.html).toContain('現在: サーバー保存'));
    expect(page.element('#restore-local').disabled).toBe(true);
    expect(page.html).toContain('ローカル保存モードで利用できます（サーバー接続中は利用できません）');
    finish(JSON.stringify(backupOf([])));
    await vi.waitFor(() =>
      expect(page.banner).toBe('サーバー接続へ切り替わったためローカル復元を中止しました。'),
    );
    expect(page.confirm).not.toHaveBeenCalled();
    expect(page.progress).toEqual(stored);
  });
  it('[RV-4] 30 回連続正解のファイルを復元できる', async () => {
    const items = Array.from({ length: 30 }, (_, index) =>
      attempt({ elapsedMs: 1000, createdAt: day(index) }),
    );
    const page = await (await open()).load();
    choose(page, { ...emptyProgress(), attempts: items });
    await vi.waitFor(() => expect(page.progress?.attempts).toHaveLength(30));
    expect(page.progress?.srs[0].intervalDays).toBe(36500);
  });
  it('取り込みの上限を超える件数でも全件を書き出し、注意を示す', async () => {
    const items = Array.from({ length: 5001 }, (_, index) => attempt({ elapsedMs: index }));
    const page = await (await open({ ...emptyProgress(), attempts: items })).load();
    expect((await exported(page)).attempts).toHaveLength(5001);
    expect(page.banner).toContain('ローカル復元用として保管してください');
  });
  it('[RV-3] サーバーの書き出しを端末へ復元してから取り込んでも、D1 の件数と復習状態が変わらない', async () => {
    const call = await startServer();
    const serverProgress = async (): Promise<Progress> =>
      (await (await call('/api/progress')).json()) as Progress;
    const seed = {
      attempts: [
        attempt({ lowConfidence: true }),
        attempt({ mode: 'retention', gapDays: 3, createdAt: day(4) }),
        attempt({ questionId: second.id, choice: second.answer, createdAt: '2026-10-06T09:00:00+09:00' }),
      ],
      sessions: [session()],
    };
    expect((await call('/api/import', 'POST', seed)).status).toBe(200);
    const before = await serverProgress();

    const connected = await open(undefined, undefined, true);
    connected.respond = call;
    await connected.load();
    const file = await exported(connected);
    expect(file.source).toBe('server');

    const page = await open();
    page.respond = call;
    await page.load();
    choose(page, file);
    await vi.waitFor(() => expect(page.progress?.attempts).toHaveLength(3));
    expect(page.confirm.mock.calls[0][0]).toContain('『自信なし』の記録が含まれない');
    expect(page.banner).toContain('『自信なし』の記録が含まれない');

    const posts = () => page.requests.filter((item) => item.path === '/api/import');
    page.submit('#token-form', { token: 'test-token' });
    await vi.waitFor(() => expect(page.html).toContain('現在: サーバー保存'));
    const restored = page.storage.get(PROGRESS)!;
    page.click('#import');
    await vi.waitFor(() => expect(page.banner).toContain('取り込み対象の新しい履歴はありませんでした'));
    expect(posts()).toHaveLength(0);
    expect(page.progress).toBeNull();
    expect(await serverProgress()).toEqual(before);

    // 新しい 1 件を足した場合は、その 1 件だけを送る。
    const added = attempt({ createdAt: day(20) });
    const local = JSON.parse(restored) as Progress;
    applyAttempts(local, [added]);
    page.storage.set(PROGRESS, JSON.stringify(local));
    page.go('#home');
    page.go('#settings');
    page.click('#import');
    await vi.waitFor(() =>
      expect(page.banner).toBe(
        'ローカル履歴を取り込みました（新規 解答 1件・セッション 0件／重複除外 4件）。',
      ),
    );
    expect(posts().map((item) => item.body)).toEqual([{ attempts: [added], sessions: [] }]);
    const after = await serverProgress();
    expect([after.attempts.length, after.sessions.length, after.retentionChecks.length]).toEqual([4, 1, 1]);
  });
  it('[G2] 続けて押しても 1 回だけ取り込み、途中で足された端末の履歴は消さない', async () => {
    const page = await open(progressOf([attempt()]), undefined, true);
    let respond: (() => void) | undefined;
    page.respond = (path) => {
      if (path !== '/api/import') return Response.json(emptyProgress());
      return new Promise((resolve) => (respond = () => resolve(Response.json({ ok: true }))));
    };
    await page.load();
    page.click('#import');
    expect(page.element('#import').disabled).toBe(true);
    page.fire('#import', 'click');
    // 別の画面から戻って描き直しても、終わるまで押せない。
    page.go('#home');
    page.go('#settings');
    expect(page.element('#import').disabled).toBe(true);
    await vi.waitFor(() => expect(respond).toBeDefined());
    const appended = progressOf([attempt(), attempt({ createdAt: day(1) })]);
    page.storage.set(PROGRESS, JSON.stringify(appended));
    respond!();
    await vi.waitFor(() => expect(page.banner).toContain('取り込みました'));
    expect(page.requests.filter((item) => item.path === '/api/import')).toHaveLength(1);
    expect(page.progress).toEqual(appended);
    expect(page.element('#import').disabled).toBe(false);
  });
  it('取り込みに失敗したら履歴を残し、もう一度押せるようにする', async () => {
    const stored = progressOf([attempt()]);
    const page = await open(stored, undefined, true);
    page.respond = (path) =>
      path === '/api/import'
        ? Response.json({ error: 'サーバー処理に失敗しました' }, { status: 500 })
        : Response.json(emptyProgress());
    await page.load();
    page.click('#import');
    await vi.waitFor(() => expect(page.alert).toHaveBeenCalledWith('サーバー処理に失敗しました'));
    await vi.waitFor(() => expect(page.element('#import').disabled).toBe(false));
    expect(page.progress).toEqual(stored);
  });
  it('差分が API の上限を超えるなら、一部だけを送らずに中止する', async () => {
    const items = Array.from({ length: 5001 }, (_, index) => attempt({ elapsedMs: index }));
    const page = await open({ ...emptyProgress(), attempts: items }, undefined, true);
    page.respond = () => Response.json(emptyProgress());
    await page.load();
    page.click('#import');
    await vi.waitFor(() => expect(page.alert).toHaveBeenCalled());
    expect(page.alert.mock.calls[0][0]).toContain('上限');
    expect(page.requests.some((item) => item.path === '/api/import')).toBe(false);
    expect(page.progress?.attempts).toHaveLength(5001);
  });
});
