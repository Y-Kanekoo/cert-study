import { beforeAll, describe, expect, it } from 'vitest';
import { bundlePlan } from '../scripts/build-worker';
import { loadExam } from '../scripts/content';
import { drawPlanDeck, resolvePlanDeck } from '../src/client/logic';
import { addDays, diffCalendarDays } from '../src/shared/ap-schedule';
import { inSubtree, topicMap } from '../src/shared/content';
import { planAnnouncement, planOutputView, type ViewNode } from '../src/shared/plan-view';
import {
  buildPlan,
  buildShareText,
  describeDeck,
  EXAM_LABELS,
  formatHours,
  hasPlanner,
  LEVEL_LABELS,
  MINUTE_OPTIONS,
  parsePlanHash,
  parsePlannerQuery,
  planDeckHref,
  planDeckSpec,
  selectableRange,
  serializePlannerQuery,
  shareIntentUrl,
  summarizePlannerBank,
  type DeckSection,
  type PlannerBankSummary,
  type PlannerCode,
  type PlannerInput,
} from '../src/shared/planner';
import { FORBIDDEN_LEGAL_WORDS } from '../src/shared/seo';
import type { Attempt, ExamConfig, Question, Syllabus } from '../src/shared/types';
import { toHtml } from '../src/worker/plan';

const CODES: PlannerCode[] = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'];
/** 苦手分野の選び方 512 通り（なし〜全 9 分野） */
const subsets = Array.from({ length: 512 }, (_, bits) => CODES.filter((_code, i) => bits & (1 << i)));
const sections: DeckSection[] = ['A', 'B', 'AB'];
const at = (text: string): Date => new Date(`${text}+09:00`);
const NOW = at('2027-01-10T12:00:00');
/** 状態が変わる日をすべて含む */
const moments = [
  '2026-12-20T12:00:00',
  '2027-01-10T12:00:00',
  '2027-01-27T09:59:00',
  '2027-01-27T10:00:00',
  '2027-02-06T00:00:00',
  '2027-02-15T12:00:00',
  '2027-02-16T17:00:00',
  '2027-02-19T12:00:00',
  '2027-02-20T00:00:00',
  '2027-03-03T00:00:00',
  '2027-03-14T12:00:00',
  '2027-03-15T12:00:00',
  '2027-03-16T00:00:00',
  '2027-03-28T00:00:00',
  '2030-01-01T00:00:00',
].map(at);

let config: ExamConfig;
let syllabus: Syllabus;
let questions: Question[];
let topics: ReturnType<typeof topicMap>;
let bank: PlannerBankSummary;
beforeAll(async () => {
  ({ config, syllabus, questions } = await loadExam('ap'));
  topics = topicMap(syllabus);
  bank = summarizePlannerBank(config, syllabus, questions);
});
const parse = (query: string, now = NOW): PlannerInput => parsePlannerQuery(query, now);
const planOf = (query: string, now = NOW) => buildPlan(parse(query, now), now, bank);
const codeOf = (question: Question): PlannerCode =>
  CODES.find((code) => inSubtree(question, `ap-L${code.slice(1)}`, topics))!;

describe('問題バンクの集計', () => {
  it('分野ごとの収録数と模擬試験の比率が、数え上げた値と一致する', () => {
    expect(hasPlanner('ap')).toBe(true);
    expect([hasPlanner('fe'), hasPlanner('jstqb')]).toEqual([false, false]);
    expect(
      bank.categories.map(({ code, mockWeight, aMcq, bMcq, bSelf }) => [code, mockWeight, aMcq, bMcq, bSelf]),
    ).toEqual([
      ['l1', 0.12, 35, 8, 3],
      ['l2', 0.16, 36, 5, 3],
      ['l3', 0.25, 56, 19, 8],
      ['l4', 0.09, 25, 3, 3],
      ['l5', 0.05, 27, 3, 3],
      ['l6', 0.1, 15, 4, 4],
      // 科目B は記述 1 問だけ。選択式はない。
      ['l7', 0.07, 14, 0, 1],
      ['l8', 0.08, 24, 3, 3],
      ['l9', 0.08, 19, 0, 0],
    ]);
    expect([bank.totalQuestions, bank.totalA, bank.totalBMcq, bank.totalBSelf]).toEqual([324, 251, 45, 28]);
    expect([bank.securityBMcq, bank.securityBSelf]).toEqual([8, 4]);
    expect(bank.sibling?.url).toMatch(/^https:\/\/fe-study\./);
  });
  it('問題が 0 問でも、分野や模擬試験が欠けていても例外にしない', () => {
    const broken: PlannerBankSummary[] = [
      summarizePlannerBank(config, syllabus, []),
      summarizePlannerBank(config, { ...syllabus, tree: [] }, questions),
      summarizePlannerBank({ ...config, mockExams: [], siblings: undefined }, syllabus, questions),
      summarizePlannerBank(config, { ...syllabus, tree: syllabus.tree.slice(3) }, questions),
    ];
    for (const value of broken) {
      expect(value.categories).toHaveLength(9);
      for (const now of moments)
        for (const exam of ['a', 'b', 'both']) {
          const plan = buildPlan(parse(`exam=${exam}&weak=l1,l9`, now), now, value);
          expect(JSON.stringify(plan)).not.toMatch(/null,"daily|NaN|Infinity/);
          expect(plan.deck.total).toBeLessThanOrEqual(10);
          expect(planOutputView(plan, value).map(toHtml).join('')).not.toMatch(/NaN|Infinity|undefined/);
        }
    }
    expect(planDeckSpec({ section: 'AB', weak: ['l1'] }, broken[0]).total).toBe(0);
    expect(broken[0].totalQuestions).toBe(0);
  });
});

describe('今日の10問の配分', () => {
  it('512 通りの苦手分野と 3 つの科目区分のすべてで、枠・上限・在庫・必須セキュリティを守る', () => {
    const expected = { A: [10, 0, 0], B: [0, 10, 2], AB: [7, 3, 1] };
    for (const section of sections)
      for (const weak of subsets) {
        const label = `${section} ${weak.join(',')}`;
        const spec = planDeckSpec({ section, weak }, bank);
        expect([spec.a, spec.b, spec.self], label).toEqual(expected[section]);
        expect(spec.total, label).toBe(10);
        expect(
          spec.slots.reduce((sum, { count }) => sum + count, 0),
          label,
        ).toBe(10);
        expect(spec.security, label).toBe(section === 'A' ? 0 : 1);

        // 分野・形式ごとの割り当てが、収録数を超えない。
        const used = new Map<string, number>();
        for (const slot of spec.slots) {
          expect(slot.count, label).toBeGreaterThan(0);
          const topicId = slot.topicId === 'ap-M11' ? 'ap-L3' : slot.topicId;
          const key = `${topicId}:${slot.section}:${slot.kind}`;
          used.set(key, (used.get(key) ?? 0) + slot.count);
        }
        for (const { topicId, aMcq, bMcq, bSelf } of bank.categories) {
          expect(used.get(`${topicId}:A:choice`) ?? 0, label).toBeLessThanOrEqual(aMcq);
          expect(used.get(`${topicId}:B:choice`) ?? 0, label).toBeLessThanOrEqual(bMcq);
          expect(used.get(`${topicId}:B:self`) ?? 0, label).toBeLessThanOrEqual(bSelf);
        }
        expect(used.has('ap-L9:B:choice') || used.has('ap-L9:B:self'), label).toBe(false);

        // 苦手分野は上限まで使い、残りをほかの分野に回す。全 9 分野では回す先がない。
        const weakOf = (side: 'A' | 'B'): number =>
          [...used].reduce((sum, [key, count]) => {
            const [topicId, sideOfKey] = key.split(':');
            const isWeak = weak.some((code) => topicId === `ap-L${code.slice(1)}`);
            return sideOfKey === side && isWeak ? sum + count : sum;
          }, 0);
        expect([spec.weakA, spec.weakB], label).toEqual([weakOf('A'), weakOf('B')]);
        if (weak.length === 0) expect([spec.weakA, spec.weakB], label).toEqual([0, 0]);
        else if (weak.length < 9) {
          if (spec.a) expect(spec.weakA, label).toBe(section === 'A' ? 7 : 5);
          // ほかの分野の在庫（科目B の 7 問と記述）だけで埋まる組み合わせでは、上限を守る。
          const others = bank.categories.filter(({ code }) => !weak.includes(code));
          const otherMcq = others.reduce((sum, { bMcq }) => sum + bMcq, 0);
          const otherSelf = others.reduce((sum, { bSelf }) => sum + bSelf, 0);
          const limit = section === 'AB' ? 2 : weak.includes('l3') ? 7 : 6;
          if (spec.b && otherMcq >= 8 && otherSelf >= 2) expect(spec.weakB, label).toBeLessThanOrEqual(limit);
        }
      }
  });
  it('配分どおりの問題を重複なく取り出せる（512 通り × 3 区分）', () => {
    for (const section of sections)
      for (const weak of subsets) {
        const label = `${section} ${weak.join(',')}`;
        const spec = planDeckSpec({ section, weak }, bank);
        const deck = drawPlanDeck({ section, weak }, questions, topics, [], bank, () => 0.5);
        expect(new Set(deck.map(({ id }) => id)).size, label).toBe(10);
        expect(deck.filter((question) => question.section === 'A').length, label).toBe(spec.a);
        expect(deck.filter((question) => question.type === 'self').length, label).toBe(spec.self);
        const weakCount = deck.filter((question) => weak.includes(codeOf(question))).length;
        expect(weakCount, label).toBe(spec.weakA + spec.weakB);
        if (spec.b)
          expect(
            deck.some((question) => question.section === 'B' && inSubtree(question, 'ap-M11', topics)),
            label,
          ).toBe(true);
      }
  });
  it('同じ条件なら必ず同じ配分になり、苦手の並び順にも左右されない', () => {
    for (const section of sections) {
      const spec = planDeckSpec({ section, weak: ['l2', 'l5', 'l8'] }, bank);
      expect(planDeckSpec({ section, weak: ['l8', 'l2', 'l5'] }, bank)).toEqual(spec);
      expect(planDeckSpec({ section, weak: ['l2', 'l5', 'l8'] }, bank)).toEqual(spec);
    }
  });
  it.each<[DeckSection, PlannerCode[], number, string]>([
    [
      'B',
      ['l7'],
      1,
      '苦手（システム戦略）1問 + 必須セキュリティ・他分野 9問 = 計10問（うち記述セルフ採点 2問を含む）',
    ],
    [
      'B',
      ['l9'],
      0,
      '※「企業と法務（L9）」は科目Bの収録がありません。必須セキュリティ＋科目B収録分野 10問（うち記述セルフ採点 2問を含む）を出題します。',
    ],
    [
      'B',
      ['l3'],
      7,
      '苦手（技術要素／必須セキュリティを含む）7問 + 他分野 3問 = 計10問（うち記述セルフ採点 2問を含む）',
    ],
    [
      'AB',
      ['l1', 'l3'],
      7,
      '科目A 7問（うち苦手 5問） + 科目B 3問（必須セキュリティ含む・うち記述セルフ採点 1問） = 計10問',
    ],
    ['A', [], 0, '模擬試験の出題比率に沿った全分野 10問を出題します。'],
  ])('%s・苦手 %j の内訳を実数で示す', (section, weak, weakTotal, text) => {
    const spec = planDeckSpec({ section, weak }, bank);
    expect(spec.weakA + spec.weakB).toBe(weakTotal);
    expect(describeDeck(spec, weak, bank)).toBe(text);
  });
  it.each<[PlannerCode, number]>([
    ['l4', 5],
    ['l5', 5],
    ['l6', 6],
    ['l7', 1],
    ['l8', 5],
  ])('科目B の %s は、記述 2 問までの範囲で %i 問になる', (code, count) => {
    expect(planDeckSpec({ section: 'B', weak: [code] }, bank).weakB).toBe(count);
  });
});

describe('出題する問題の選び方', () => {
  const attempt = (questionId: string, correct: boolean, createdAt: string): Attempt => ({
    questionId,
    mode: 'practice',
    correct,
    choice: 0,
    selfScore: null,
    lowConfidence: false,
    gapDays: null,
    elapsedMs: 1,
    createdAt,
  });
  const request = { section: 'A' as const, weak: ['l9' as const] };
  const inL9 = (): Question[] =>
    questions.filter((question) => question.section === 'A' && codeOf(question) === 'l9');
  const weakIds = (deck: Question[]): string[] =>
    deck.filter((question) => codeOf(question) === 'l9').map(({ id }) => id);

  it('直近で間違えた問題 → 未解答 → 解いた問題の順に選ぶ', () => {
    const pool = inL9().map(({ id }) => id);
    expect(pool).toHaveLength(19);
    // 4 問は最後に不正解、10 問は最後に正解、5 問は未解答。
    const wrong = pool.slice(0, 4);
    const solved = pool.slice(4, 14);
    const fresh = pool.slice(14);
    const attempts = [
      ...wrong.flatMap((id) => [
        attempt(id, false, '2027-01-02T00:00:00.000Z'),
        attempt(id, true, '2027-01-01T00:00:00.000Z'),
      ]),
      ...solved.flatMap((id) => [
        attempt(id, false, '2027-01-01T00:00:00.000Z'),
        attempt(id, true, '2027-01-02T00:00:00.000Z'),
      ]),
    ];
    for (const random of [() => 0, () => 0.5, () => 0.999]) {
      const ids = weakIds(drawPlanDeck(request, questions, topics, attempts, bank, random));
      expect(ids).toHaveLength(7);
      expect(ids.filter((id) => wrong.includes(id))).toHaveLength(4);
      expect(ids.filter((id) => fresh.includes(id))).toHaveLength(3);
      expect(ids.filter((id) => solved.includes(id))).toHaveLength(0);
    }
  });
  it('別の10問では、収録数が足りる限り直前の10問を避ける', () => {
    for (const section of sections)
      for (const weak of [[], ['l2'], ['l1', 'l3'], ['l9']] as PlannerCode[][]) {
        const first = drawPlanDeck({ section, weak }, questions, topics, [], bank, () => 0.3);
        const attempts = first.map(({ id }) => attempt(id, false, '2027-01-10T00:00:00.000Z'));
        const avoid = new Set(first.map(({ id }) => id));
        const second = drawPlanDeck({ section, weak }, questions, topics, attempts, bank, () => 0.3, avoid);
        expect(second).toHaveLength(10);
        // 重複してよいのは、枠の 2 回分に収録数が届かない分野・形式だけ。
        const shortage = planDeckSpec({ section, weak }, bank).slots.reduce((sum, slot) => {
          const stock = questions.filter(
            (question) =>
              question.section === slot.section &&
              (question.type === 'self') === (slot.kind === 'self') &&
              inSubtree(question, slot.topicId, topics),
          ).length;
          return sum + Math.max(0, slot.count * 2 - stock);
        }, 0);
        const repeated = second.filter(({ id }) => avoid.has(id)).length;
        expect(repeated, `${section} ${weak.join()}`).toBe(shortage);
        if (section !== 'B') expect(repeated).toBe(0);
      }
    // 記述が 1 問しかない分野では、同じ問題を使ってでも表示した内訳を守る。
    const l7 = drawPlanDeck({ section: 'B', weak: ['l7'] }, questions, topics, [], bank, () => 0.3);
    const again = drawPlanDeck(
      { section: 'B', weak: ['l7'] },
      questions,
      topics,
      [],
      bank,
      () => 0.3,
      new Set(l7.map(({ id }) => id)),
    );
    expect(again.filter((question) => codeOf(question) === 'l7')).toHaveLength(1);
  });
  it('科目A → 科目B の選択式 → 記述の順に並べる', () => {
    const deck = drawPlanDeck({ section: 'AB', weak: [] }, questions, topics, [], bank, Math.random);
    expect(deck.map((question) => (question.type === 'self' ? 'self' : question.section)).join()).toBe(
      'A,A,A,A,A,A,A,B,B,self',
    );
  });
});

describe('出題リンク', () => {
  it('作ったリンクを読み戻すと同じ条件になる（全 512 通り。全 9 分野だけはしぼらない扱い）', () => {
    for (const section of sections)
      for (const weak of subsets)
        expect(parsePlanHash(planDeckHref({ section, weak }).slice(1), topics)).toEqual({
          section,
          weak: weak.length === 9 ? [] : weak,
        });
  });
  it.each([
    ['', null],
    ['#practice', null],
    ['#practice?section=A&count=10', null],
    ['#practice?section=A&src=x', null],
    ['#practice?section=C&src=plan', null],
    ['#practice?section=__proto__&src=plan', null],
    ['#practice?src=plan', null],
    ['#mock?section=A&src=plan', null],
    ['#practice?section=A&src=plan&question=ap-a-0001', null],
    ['#practice?section=A&src=plan&question=', null],
    ['#practice?section=A&src=plan', []],
    ['#practice?section=A&src=plan&count=999', []],
    ['#practice?section=A&src=plan&topics=ap-M01,ap-L10,ap-L1x,__proto__,constructor', []],
    ['#practice?section=A&src=plan&topics=ap-L3,ap-L1,ap-L3', ['l1', 'l3']],
  ])('%s', (hash, weak) => {
    const request = parsePlanHash(hash, topics);
    expect(request?.weak ?? null).toEqual(weak);
    if (request) expect(planDeckSpec(request, bank).total).toBe(10);
  });
  it('シラバスにない分野と、問題が 0 問の場合を例外なく扱う', () => {
    expect(parsePlanHash('#practice?section=A&src=plan&topics=ap-L1', new Map())?.weak).toEqual([]);
    const hash = '#practice?section=AB&topics=ap-L1&count=10&src=plan';
    const empty = summarizePlannerBank(config, syllabus, []);
    expect(resolvePlanDeck(hash, [], topics, [], empty, Math.random)).toBeNull();
    expect(resolvePlanDeck('#home', questions, topics, [], bank, Math.random)).toBeNull();
    expect(resolvePlanDeck(hash, questions, topics, [], bank, Math.random)?.questions).toHaveLength(10);
  });
});

describe('入力と共有 URL', () => {
  const fallback: PlannerInput = {
    exam: 'both',
    date: '2027-02-19',
    bdate: '2027-03-15',
    min: 45,
    lvl: 'mid',
    weak: [],
  };
  it.each<[string, Partial<PlannerInput>]>([
    ['', {}],
    ['min=', {}],
    ['min=0x1e', {}],
    ['min=-5', {}],
    ['min=1e9', {}],
    ['min=45.5', {}],
    ['min=%EF%BC%93%EF%BC%90', {}],
    ['min=99999', {}],
    ['min=0', { min: 15 }],
    ['min=75', { min: 60 }],
    ['min=105', { min: 90 }],
    ['min=76', { min: 90 }],
    ['min=9999', { min: 120 }],
    ['min=30&min=120', { min: 30 }],
    ['exam=a&exam=b', { exam: 'a' }],
    ['exam=A', {}],
    ['exam=__proto__&lvl=constructor&weak=__proto__,toString', {}],
    ['date=2027-02-30', {}],
    ['date=2027-02-10', { date: '2027-02-10' }],
    ['date=2027-01-01', { date: '2027-02-06' }],
    ['date=2027-12-31', { date: '2027-02-19' }],
    ['bdate=2027-03-10', { bdate: '2027-03-10' }],
    ['bdate=2027-02-28', { bdate: '2027-03-03' }],
    ['exam=b', { exam: 'b', date: '2027-03-15' }],
    ['exam=b&date=2027-02-19', { exam: 'b', date: '2027-03-03' }],
    ['exam=b&date=2027-03-10&bdate=2027-03-05', { exam: 'b', date: '2027-03-10' }],
    ['weak=l9,l2,l2,l10,L1,', { weak: ['l2', 'l9'] }],
    ['weak=l1,l2,l3,l4,l5,l6,l7,l8', { weak: CODES.slice(0, 8) }],
    ['weak=l9,l8,l7,l6,l5,l4,l3,l2,l1', {}],
  ])('「%s」を安全な値に直す', (query, expected) => {
    expect(parse(query)).toEqual({ ...fallback, ...expected });
  });
  it('過ぎた日は今日まで、期間の終了後は最終日に直し、科目A の終了後は科目B を既定にする', () => {
    expect(parse('date=2027-02-06', at('2027-02-10T00:00:00')).date).toBe('2027-02-10');
    expect(parse('exam=both&date=2027-02-06', at('2027-03-16T00:00:00')).date).toBe('2027-02-19');
    expect(parse('', at('2027-02-19T23:59:59')).exam).toBe('both');
    expect(parse('', at('2027-02-20T00:00:00')).exam).toBe('b');
    expect(parse('exam=a', at('2027-02-20T00:00:00')).exam).toBe('a');
    expect(selectableRange('B', '2027-03-05')).toEqual({ min: '2027-03-05', max: '2027-03-15' });
    expect(selectableRange('B', '2027-04-01')).toEqual({ min: '2027-03-15', max: '2027-03-15' });
  });
  it('正規の URL は許可した項目だけを含み、科目B の既定日と空の苦手分野を省く', () => {
    const canonical = (query: string): string => serializePlannerQuery(parse(query));
    expect(canonical('utm_source=x&fbclid=1&exam=both&date=2027-02-15&weak=l3,l1&utm_content=y')).toBe(
      'exam=both&date=2027-02-15&min=45&lvl=mid&weak=l1,l3',
    );
    expect(canonical('bdate=2027-03-10')).toBe('exam=both&date=2027-02-19&bdate=2027-03-10&min=45&lvl=mid');
    expect(canonical('exam=a&bdate=2027-03-10')).toBe('exam=a&date=2027-02-19&min=45&lvl=mid');
    expect(canonical('exam=b&date=2027-03-04')).toBe('exam=b&date=2027-03-04&min=45&lvl=mid');
  });
  it('正規の URL を読み直すと必ず元の条件に戻る', () => {
    for (const now of moments)
      for (const [exam] of EXAM_LABELS)
        for (const [lvl] of LEVEL_LABELS)
          for (const min of MINUTE_OPTIONS)
            for (const weak of [[], ['l3'], ['l1', 'l9'], CODES.slice(1)])
              for (const date of ['', '2027-02-10', '2027-03-08']) {
                const query = `exam=${exam}&lvl=${lvl}&min=${min}&weak=${weak.join()}&date=${date}&bdate=${date}`;
                const input = parse(query, now);
                const url = serializePlannerQuery(input);
                expect(parse(url, now)).toEqual(input);
                expect(serializePlannerQuery(parse(url, now))).toBe(url);
              }
  });
});

describe('計画の計算', () => {
  it('手計算した残り日数・時間・問題数と一致する', () => {
    expect(planOf('')).toMatchObject({
      mode: 'normal',
      targets: [
        { subject: 'A', date: '2027-02-19', remainingDays: 40 },
        { subject: 'B', date: '2027-03-15', remainingDays: 64 },
      ],
      studyMinutes: 2880,
      dailyQuestions: 11,
      plannedQuestions: 704,
      coveragePercent: 217,
      urgency: 'steady',
      criticalReason: null,
    });
    expect([0, 5, 6, 59, 60, 2880].map(formatHours)).toEqual([
      '0時間',
      '0時間',
      '0.1時間',
      '0.9時間',
      '1時間',
      '48時間',
    ]);
  });
  it.each([
    // 残り 14 日・28 時間 / 残り 64 日・16 時間 / 残り 14 日・3.5 時間 / 残り 15 日・30 時間 / 残り 36 日・72 時間
    ['2027-02-05T12:00:00', 'exam=a&min=120', 'critical', 'daysOnly', '直近の目標日まで残り14日以下のため'],
    ['2027-01-10T12:00:00', 'exam=b&min=15', 'critical', 'hoursOnly', '総勉強時間が20時間に届かないため'],
    ['2027-02-05T12:00:00', 'exam=a&min=15', 'critical', 'both', '残り日数・総勉強時間とも限られるため'],
    ['2027-02-04T12:00:00', 'exam=a&min=120', 'focused', null, '残り5週間以内なので'],
    ['2027-01-15T12:00:00', 'exam=a&min=120', 'focused', null, '残り5週間以内なので'],
    ['2027-01-14T12:00:00', 'exam=a&min=120', 'steady', null, '出題比率の高い分野と苦手分野から始め'],
  ])('%s %s は %s（%s）で、理由に合う文言を出す', (now, query, urgency, criticalReason, text) => {
    const plan = planOf(query, at(now));
    expect([plan.urgency, plan.criticalReason]).toEqual([urgency, criticalReason]);
    expect(plan.notTodo.map(({ instead }) => instead).join('\n')).toContain(text);
    if (criticalReason !== 'daysOnly') expect(JSON.stringify(plan.notTodo)).not.toContain('残り14日以下');
  });
  it('どの入力と日時でも数値が有限かつ 0 以上で、画面に異常な値が出ない', () => {
    for (const now of moments)
      for (const [exam] of EXAM_LABELS)
        for (const [lvl] of LEVEL_LABELS)
          for (const min of MINUTE_OPTIONS)
            for (const date of ['', '2027-02-06', '2027-03-03'])
              for (const weak of ['', 'l7', 'l1,l3']) {
                const plan = planOf(`exam=${exam}&lvl=${lvl}&min=${min}&date=${date}&weak=${weak}`, now);
                for (const value of [
                  plan.studyMinutes,
                  plan.dailyQuestions,
                  plan.plannedQuestions,
                  plan.coveragePercent,
                  ...plan.targets.map(({ remainingDays }) => remainingDays),
                ])
                  expect(Number.isSafeInteger(value) && value >= 0).toBe(true);
                expect(plan.studyMinutes).toBeGreaterThan(0);
                expect(plan.dailyQuestions).toBeGreaterThan(0);
                expect(plan.targets.length).toBeGreaterThan(0);
                expect(plan.milestones.length).toBeGreaterThan(0);
              }
  });
  it('目標日の当日と試験期間の終了後は、割り算をせず専用の計画に切り替える', () => {
    const dayOf = planOf('exam=b&min=30', at('2027-03-15T08:00:00'));
    expect([dayOf.mode, dayOf.dailyQuestions, dayOf.plannedQuestions]).toEqual(['dayOf', 10, 10]);
    const closed = planOf('exam=both', at('2027-03-16T00:00:00'));
    expect([closed.mode, closed.switchedToB, closed.deck.section]).toEqual(['closed', true, 'B']);
    const lastOfA = planOf('exam=both', at('2027-02-19T08:00:00'));
    expect([lastOfA.mode, lastOfA.targets.map(({ remainingDays }) => remainingDays)]).toEqual([
      'normal',
      [0, 24],
    ]);
  });
  it('科目A の終了後は、どの科目の URL を開いても科目B の計画と出題にする', () => {
    for (const exam of ['a', 'b', 'both'])
      for (const now of moments.filter((moment) => moment >= at('2027-02-20T00:00:00'))) {
        const plan = planOf(`exam=${exam}&date=2027-02-10`, now);
        expect(plan.targets.map(({ subject }) => subject)).toEqual(['B']);
        expect([plan.deck.section, plan.deck.a]).toEqual(['B', 0]);
        expect(plan.deckHref).toContain('section=B&');
      }
  });
  it('進め方は今日から最後の目標日までを隙間も重なりもなく 8 期以内で埋める', () => {
    for (const now of moments)
      for (const query of ['', 'exam=a', 'exam=b', 'date=2027-02-06&bdate=2027-03-03', 'lvl=start&weak=l5']) {
        const plan = planOf(query, now);
        const { milestones, targets, schedule } = plan;
        expect(milestones.length).toBeLessThanOrEqual(8);
        expect(milestones[0].start).toBe(schedule.jstDate);
        if (plan.mode !== 'normal') continue;
        expect(milestones.at(-1)!.end).toBe(targets.at(-1)!.date);
        milestones.forEach(({ start, end }, index) => {
          expect(diffCalendarDays(end, start)).toBeGreaterThanOrEqual(0);
          if (index) expect(start).toBe(addDays(milestones[index - 1].end, 1));
        });
        if (targets.length === 2) {
          const first = milestones.find(({ subject }) => subject === 'B')!;
          expect(first.start).toBe(addDays(targets[0].date, 1));
          expect(first.title).toContain('科目B 専念フェーズ');
        }
      }
  });
});

describe('やらないこと（G8）', () => {
  it('どの組み合わせでも、情報セキュリティと技術要素、苦手分野を後回しにしない', () => {
    for (const now of moments)
      for (const weak of subsets)
        for (const exam of ['a', 'b', 'both']) {
          const plan = planOf(`exam=${exam}&min=${weak.length % 2 ? 15 : 120}&weak=${weak.join()}`, now);
          expect(plan.notTodo.length).toBeGreaterThan(0);
          for (const { drop, dropTopics } of plan.notTodo) {
            expect(drop).not.toMatch(/セキュリティ|技術要素/);
            for (const code of ['l3', ...plan.input.weak])
              expect(dropTopics).not.toContain(`ap-L${code.slice(1)}`);
            expect(dropTopics.join()).not.toContain('ap-M11');
          }
        }
  });
  it('技術要素の出題比率が下がっても、後回しの候補に入れない', () => {
    const lowered: PlannerBankSummary = {
      ...bank,
      categories: bank.categories.map((stat) => (stat.code === 'l3' ? { ...stat, mockWeight: 0.01 } : stat)),
    };
    const plan = buildPlan(parse('exam=a'), NOW, lowered);
    const dropped = plan.notTodo.flatMap(({ dropTopics }) => dropTopics);
    expect(dropped.length).toBeGreaterThan(0);
    expect(dropped).not.toContain('ap-L3');
  });
  it('比率は「本アプリの模擬試験配分」と明記し、上位 3 分野の合計を計算で示す', () => {
    const text = planOf('exam=a')
      .notTodo.map(({ instead }) => instead)
      .join('\n');
    expect(text).toContain(
      '本アプリの模擬試験配分では、技術要素・コンピュータシステム・基礎理論の3分野が出題の53%',
    );
  });
});

describe('公開する文言', () => {
  const inputs = ['', 'exam=a&min=15&lvl=start&weak=l1', 'exam=b&weak=l9,l7', 'weak=l2,l3,l4,l5,l6,l7,l8,l9'];
  const textOf = (node: ViewNode): string =>
    typeof node === 'string' ? node : node.children.map(textOf).join('');
  /** X の数え方。URL は 23、半角の範囲は 1、それ以外は 2 */
  const xWeight = (text: string): number =>
    Array.from(text.replace(/https:\/\/\S+/g, 'x'.repeat(23))).reduce((sum, char) => {
      const code = char.codePointAt(0)!;
      return sum + (code <= 0x10ff || (code >= 0x2000 && code <= 0x200d) || code === 0x2026 ? 1 : 2);
    }, 0);
  const banned = [...FORBIDDEN_LEGAL_WORDS, '配点', '国家資格921問', '絶対', '必ず合格'];

  it('どの状態の画面・共有文・読み上げにも禁止語がなく、共有文は 280 字に収まる', () => {
    for (const now of moments)
      for (const query of inputs) {
        const plan = planOf(query, now);
        const url = `https://ap-study.ykanekoo.workers.dev/plan?${serializePlannerQuery(plan.input)}`;
        const share = buildShareText(plan, url);
        const view = planOutputView(plan, bank);
        const all = [view.map(toHtml).join(''), view.map(textOf).join(''), share, planAnnouncement(plan)];
        for (const text of all) {
          for (const word of banned) expect(text, word).not.toContain(word);
          expect(text).not.toMatch(/NaN|Infinity|undefined|-\d+(?:日|問|時間)/);
        }
        expect(xWeight(share)).toBeLessThanOrEqual(280);
        expect(share).toContain('IPA とは無関係');
        expect(share.endsWith(`\n${url}`)).toBe(true);
        expect(new URL(shareIntentUrl(share)).searchParams.get('text')).toBe(share);
      }
  });
  it('/plan.js にも禁止語がなく、危険な DOM 操作と未置換の定義を含まない', async () => {
    const js = await bundlePlan(bank);
    for (const word of banned) expect(js, word).not.toContain(word);
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write|\beval\(|new Function/);
    expect(js).not.toMatch(/__[A-Z_]+__|E2E_|\bfetch\(/);
    expect(js).toContain('totalQuestions:324');
    // 増えすぎたときに気付けるよう、現在の大きさに少し余裕を持たせた上限を置く。
    expect(new TextEncoder().encode(js).byteLength).toBeLessThan(24_000);
  });
});
