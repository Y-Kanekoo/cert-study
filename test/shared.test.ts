import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { MAX_INTERVAL_DAYS, updateSrs, dueQueue } from '../src/shared/sm2';
import {
  aggregateTopics,
  composeMock,
  retentionRates,
  selectRetention,
  weakTopics,
} from '../src/shared/study';
import { loadExam } from '../scripts/content';
import { inSubtree, leafIds, topicMap, validateQuestionLinks } from '../src/shared/content';
import type { Attempt, Question, SrsState, Syllabus } from '../src/shared/types';

const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const fe = read<Syllabus>('content/fe/syllabus.json');
const questions = read<Question[]>('test/fixtures/fe.json');
describe('共有ロジック', () => {
  it('FE 科目B 模擬は常にアルゴリズム 16 問・情報セキュリティ 4 問で構成する', async () => {
    const { config, syllabus, questions: bank } = await loadExam('fe');
    const mock = config.mockExams.find((item) => item.id === 'fe-B')!;
    const topics = topicMap(syllabus);
    for (let seed = 1; seed <= 200; seed++) {
      // 線形合同法。失敗した種を再現できるよう、Math.random は使わない。
      let state = seed;
      const random = (): number => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
      const selected = composeMock(bank, mock, syllabus, random);
      const count = (prefix: string): number =>
        selected.filter((question) => inSubtree(question, prefix, topics)).length;
      expect([new Set(selected).size, count('fe-L1'), count('fe-L3')], `種 ${seed}`).toEqual([20, 16, 4]);
      expect(selected.every((question) => question.section === 'B')).toBe(true);
    }
  });
  it('SM-2を更新し、失敗を翌日の優先キューに入れる', () => {
    const at = '2026-10-01T00:00:00.000Z';
    const first = updateSrs(undefined, questions[0].id, 4, at);
    expect(first.repetitions).toBe(1);
    expect(first.intervalDays).toBe(1);
    const second = updateSrs(first, questions[0].id, 4, '2026-10-02T00:00:00.000Z');
    expect(second.intervalDays).toBe(6);
    const failed = updateSrs(second, questions[0].id, 1, '2026-10-03T00:00:00.000Z');
    expect(failed.repetitions).toBe(0);
    expect(failed.lapses).toBe(1);
    expect(failed.ease).toBeGreaterThanOrEqual(1.3);
    expect(dueQueue([failed], '2026-10-04T00:00:00.000Z')).toHaveLength(1);
  });
  it.each([3, 4, 5])('[RV-4] 品質 %i で 5,000 回連続正解しても間隔が上限で止まる', (quality) => {
    let state: SrsState | undefined;
    let previous = 0;
    for (let index = 0; index < 5000; index++) {
      const at = new Date(Date.UTC(2026, 9, 1) + index * 60000).toISOString();
      state = updateSrs(state, 'q', quality, at);
      expect(state.intervalDays).toBeLessThanOrEqual(MAX_INTERVAL_DAYS);
      expect(Date.parse(state.dueAt) - Date.parse(at)).toBe(state.intervalDays * 86400000);
      // 品質 3 は ease が下限まで下がるが、間隔が縮むことはない。
      expect(state.intervalDays).toBeGreaterThanOrEqual(previous);
      previous = state.intervalDays;
      if (index === 29 && quality > 3) expect(state.intervalDays).toBe(MAX_INTERVAL_DAYS);
    }
    expect(state).toMatchObject({ intervalDays: 36500, repetitions: 5000, lapses: 0 });
    // 上限に達した後でも、誤答すれば翌日の復習に戻る。
    expect(updateSrs(state, 'q', 1, '2027-01-01T00:00:00.000Z')).toMatchObject({
      intervalDays: 1,
      dueAt: '2027-01-02T00:00:00.000Z',
    });
  });
  it('壊れた間隔の値からも有効な次回日時を求める', () => {
    const first = updateSrs(undefined, 'q', 5, '2026-10-01T00:00:00.000Z');
    for (const intervalDays of [Infinity, NaN, 1e12]) {
      const state = updateSrs({ ...first, repetitions: 5, intervalDays }, 'q', 5, '2026-10-01T00:00:00.000Z');
      expect(state.intervalDays).toBe(MAX_INTERVAL_DAYS);
      expect(Number.isFinite(Date.parse(state.dueAt))).toBe(true);
    }
  });
  it('重みと不足補充で模擬試験を重複なく構成する', () => {
    const config = {
      id: 'test',
      name: '試験',
      section: 'A' as const,
      questionCount: 4,
      minutes: 10,
      passRatio: 0.6,
      distribution: [
        { prefix: 'fe-L3', weight: 0.75 },
        { prefix: 'fe-L9', weight: 0.25 },
      ],
    };
    const result = composeMock(questions, config, fe, () => 0.5);
    expect(result).toHaveLength(2);
    expect(new Set(result.map((q) => q.id)).size).toBe(2);
    expect(composeMock(questions, { ...config, section: 'B' }, fe)).toHaveLength(0);
    const byCount = composeMock(
      questions,
      {
        ...config,
        distribution: [
          { prefix: 'fe-L3', count: 1 },
          { prefix: 'fe-L9', count: 3 },
        ],
      },
      fe,
      () => 0.5,
    );
    expect(byCount).toHaveLength(2);
    expect(new Set(byCount.map((q) => q.id)).size).toBe(2);
  });
  it('定着候補とトピック集計を計算する', () => {
    const state = updateSrs(undefined, questions[0].id, 4, '2026-10-01T00:00:00.000Z');
    expect(selectRetention([state], questions, 7, '2026-10-08T00:00:00.000Z')).toHaveLength(1);
    expect(selectRetention([state], questions, 14, '2026-10-08T00:00:00.000Z')).toHaveLength(0);
    const attempts: Attempt[] = [0, 1, 2].map((i) => ({
      questionId: questions[0].id,
      mode: 'practice',
      correct: i === 0,
      elapsedMs: 1000,
      createdAt: `2026-10-0${i + 1}T00:00:00.000Z`,
    }));
    const stats = aggregateTopics(fe, questions, attempts, [
      { questionId: questions[0].id, gapDays: 7, correct: false, createdAt: '2026-10-08T00:00:00.000Z' },
    ]);
    expect(stats.find((s) => s.id === questions[0].topic)?.accuracy).toBeCloseTo(1 / 3);
    expect(weakTopics(stats)[0].id).toBe(questions[0].topic);
    expect(
      retentionRates([
        { questionId: questions[0].id, gapDays: 7, correct: false, createdAt: '2026-10-08T00:00:00.000Z' },
      ])[1].rate,
    ).toBe(0);
  });
  it('コンテンツの参照を検証する', () => {
    expect(validateQuestionLinks(questions, fe)).toEqual([]);
    expect(leafIds(fe).has(questions[0].topic)).toBe(true);
    expect(validateQuestionLinks([...questions, questions[0]], fe)).toContain(
      `${questions[0].id}: ID が重複しています`,
    );
  });
});
