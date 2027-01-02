import {
  addDays,
  AP_SCHEDULE,
  diffCalendarDays,
  evaluateApSchedule,
  isCalendarDate,
  remainingDaysUntil,
  type ApScheduleState,
} from './ap-schedule';
import { inSubtree, topicMap } from './content';
import type { ExamConfig, ExamId, Question, Syllabus } from './types';

// 「最後の応用情報」合格プランナーの計算。画面・SSR・アプリが同じ関数を使い、表示と出題の食い違いをなくす。
// URL から来る値は Set / Map での照合だけに使い、オブジェクトの添字には使わない。

/** プランナーは応用情報だけで公開する。判定には配信中の exam.json の値を渡す */
export const hasPlanner = (exam: ExamId): boolean => exam === 'ap';

export const PLAN_PATH = '/plan';
/** 結果画面から同じ条件の計画へ戻るための保存先（sessionStorage） */
export const PLAN_STORAGE_KEY = 'cert-study:ap:plan';

const CODES = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'] as const;
export type PlannerCode = (typeof CODES)[number];
/** 必須の情報セキュリティを含む大分類。「やらないこと」には決して出さない */
const SECURITY_CODE: PlannerCode = 'l3';
const SECURITY_TOPIC = 'ap-M11';
const topicIdOf = (code: PlannerCode): string => `ap-L${code.slice(1)}`;
const CODE_SET: ReadonlySet<string> = new Set(CODES);
const isCode = (value: string): value is PlannerCode => CODE_SET.has(value);

export type PlannerCategoryStat = {
  code: PlannerCode;
  topicId: string;
  title: string;
  /** exam.json の模擬試験 ap-A の出題比率（0〜1） */
  mockWeight: number;
  aMcq: number;
  bMcq: number;
  bSelf: number;
};
export type PlannerBankSummary = {
  totalQuestions: number;
  totalA: number;
  totalBMcq: number;
  totalBSelf: number;
  securityBMcq: number;
  securityBSelf: number;
  categories: PlannerCategoryStat[];
  /** 試験期間の終了後に案内する姉妹アプリ */
  sibling: { name: string; url: string } | null;
};

/** 出題比率と収録数を問題バンクから数える。問題や分野が欠けていても例外にせず 0 として扱う */
export function summarizePlannerBank(
  exam: Pick<ExamConfig, 'mockExams' | 'siblings'>,
  syllabus: Syllabus,
  questions: readonly Question[],
): PlannerBankSummary {
  const topics = topicMap(syllabus);
  const distribution = exam.mockExams.find((mock) => mock.id === 'ap-A')?.distribution ?? [];
  const count = (topicId: string, section: Question['section'], self: boolean): number =>
    questions.filter(
      (question) =>
        question.section === section &&
        (question.type === 'self') === self &&
        inSubtree(question, topicId, topics),
    ).length;
  const sibling = exam.siblings?.find((item) => item.exam === 'fe');
  return {
    totalQuestions: questions.length,
    totalA: count('', 'A', false),
    totalBMcq: count('', 'B', false),
    totalBSelf: count('', 'B', true),
    securityBMcq: count(SECURITY_TOPIC, 'B', false),
    securityBSelf: count(SECURITY_TOPIC, 'B', true),
    categories: CODES.map((code) => {
      const topicId = topicIdOf(code);
      return {
        code,
        topicId,
        title: topics.get(topicId)?.at(-1)?.title ?? topicId,
        mockWeight: distribution.find((part) => part.prefix === topicId)?.weight ?? 0,
        aMcq: count(topicId, 'A', false),
        bMcq: count(topicId, 'B', false),
        bSelf: count(topicId, 'B', true),
      };
    }),
    sibling: sibling ? { name: sibling.name, url: sibling.url } : null,
  };
}

// ---- 入力と共有 URL ----

export type PlanExam = 'a' | 'b' | 'both';
export type PlanLevel = 'start' | 'mid' | 'final';
export type PlannerInput = {
  exam: PlanExam;
  /** 科目B だけを受けるときは科目B、それ以外は科目A の目標日 */
  date: string;
  /** 両方を受けるときの科目B の目標日。それ以外では既定値のまま使わない */
  bdate: string;
  min: number;
  lvl: PlanLevel;
  /** 空なら全体バランス。全 9 分野を選んだ場合も空にそろえる */
  weak: PlannerCode[];
};

export const EXAM_LABELS: readonly (readonly [PlanExam, string])[] = [
  ['both', '科目A・B 両方'],
  ['a', '科目A のみ'],
  ['b', '科目B のみ'],
];
export const LEVEL_LABELS: readonly (readonly [PlanLevel, string])[] = [
  ['start', 'これから始める'],
  ['mid', 'ひと通り学んだ'],
  ['final', '仕上げの段階'],
];
export const MINUTE_OPTIONS: readonly number[] = [15, 30, 45, 60, 90, 120];
export const PLANNER_KEYS: readonly string[] = ['exam', 'date', 'bdate', 'min', 'lvl', 'weak'];
const DEFAULT_MINUTES = 45;

const pick = <T extends string>(
  options: readonly (readonly [T, string])[],
  value: string | null,
  fallback: T,
): T => options.find(([option]) => option === value)?.[0] ?? fallback;

function parseMinutes(value: string | null): number {
  if (value === null || !/^\d{1,4}$/.test(value)) return DEFAULT_MINUTES;
  const minutes = Number(value);
  // 前から順に比べ、同じ距離なら小さい値を残す（75 → 60、105 → 90）。
  return MINUTE_OPTIONS.reduce((best, option) =>
    Math.abs(option - minutes) < Math.abs(best - minutes) ? option : best,
  );
}
/** 許可した分野だけを重複なく番号順に並べる。全 9 分野は「しぼらない」と同じなので空にする */
function parseWeak(value: string | null): PlannerCode[] {
  const selected = new Set((value ?? '').split(',').filter(isCode));
  return selected.size === CODES.length ? [] : CODES.filter((code) => selected.has(code));
}
/** 選べる日付の範囲。過ぎた日は今日まで、期間が終わった後は最終日だけにする */
export function selectableRange(subject: 'A' | 'B', jstDate: string): { min: string; max: string } {
  const { start, end } = subject === 'A' ? AP_SCHEDULE.subjectA : AP_SCHEDULE.subjectB;
  return { min: jstDate > end ? end : jstDate > start ? jstDate : start, max: end };
}
function parseDate(value: string | null, subject: 'A' | 'B', jstDate: string): string {
  const { min, max } = selectableRange(subject, jstDate);
  if (!isCalendarDate(value)) return max;
  return value < min ? min : value > max ? max : value;
}

/** 共有 URL・入力欄・保存値のすべてを通す唯一の検証。重複した項目は先頭だけを使う */
export function parsePlannerQuery(search: string | URLSearchParams, now: Date): PlannerInput {
  const params = new URLSearchParams(search);
  const { jstDate, subjectA } = evaluateApSchedule(now);
  const exam = pick(EXAM_LABELS, params.get('exam'), subjectA === 'closed' ? 'b' : 'both');
  return {
    exam,
    date: parseDate(params.get('date'), exam === 'b' ? 'B' : 'A', jstDate),
    bdate: exam === 'both' ? parseDate(params.get('bdate'), 'B', jstDate) : AP_SCHEDULE.subjectB.end,
    min: parseMinutes(params.get('min')),
    lvl: pick(LEVEL_LABELS, params.get('lvl'), 'mid'),
    weak: parseWeak(params.get('weak')),
  };
}
/** 許可した項目だけの正規の共有 URL を作る。流入時の計測用クエリは残らない */
export function serializePlannerQuery({ exam, date, bdate, min, lvl, weak }: PlannerInput): string {
  return [
    `exam=${exam}`,
    `date=${date}`,
    ...(exam === 'both' && bdate !== AP_SCHEDULE.subjectB.end ? [`bdate=${bdate}`] : []),
    `min=${min}`,
    `lvl=${lvl}`,
    ...(weak.length ? [`weak=${weak.join(',')}`] : []),
  ].join('&');
}

// ---- 今日の10問の配分 ----

export const DECK_SIZE = 10;
export type DeckSection = 'A' | 'B' | 'AB';
export type DeckRequest = { section: DeckSection; weak: PlannerCode[] };
export type DeckSlot = {
  section: 'A' | 'B';
  kind: 'choice' | 'self';
  topicId: string;
  count: number;
};
export type DeckSpec = {
  section: DeckSection;
  slots: DeckSlot[];
  total: number;
  a: number;
  b: number;
  self: number;
  /** 苦手に指定した分野から実際に出る数 */
  weakA: number;
  weakB: number;
  security: number;
};
/** 科目ごとの枠。self は記述セルフ採点の数、weak は苦手分野の上限（必須セキュリティを含む） */
const DECK_PARTS = {
  A: { a: 10, b: 0, self: 0, weakA: 7, weakB: 0 },
  B: { a: 0, b: 10, self: 2, weakA: 0, weakB: 7 },
  AB: { a: 7, b: 3, self: 1, weakA: 5, weakB: 2 },
} as const;
type Pool = 'aMcq' | 'bMcq' | 'bSelf';

/**
 * 10 問の枠を分野・科目・形式ごとに割り当てる。乱数も履歴も使わないため、同じ条件なら必ず同じ配分になる。
 * 優先順位は、科目の枠と記述の数 → 科目B の必須セキュリティ → 苦手分野 → ほかの分野。
 */
export function planDeckSpec({ section, weak }: DeckRequest, bank: PlannerBankSummary): DeckSpec {
  const part = DECK_PARTS[section];
  const weakCodes = new Set<PlannerCode>(weak);
  const byWeight = [...bank.categories].sort((x, y) => y.mockWeight - x.mockWeight);
  const weakStats = byWeight.filter(({ code }) => weakCodes.has(code));
  const otherStats = byWeight.filter(({ code }) => !weakCodes.has(code));
  const slots: DeckSlot[] = [];
  const weakCount = { A: 0, B: 0 };
  const taken = new Map<string, number>();
  const count = (key: string): number => taken.get(key) ?? 0;
  const room = (stat: PlannerCategoryStat, pool: Pool): number => stat[pool] - count(`${stat.code}:${pool}`);

  const take = (stat: PlannerCategoryStat, pool: Pool, topicId = stat.topicId): void => {
    const side = pool === 'aMcq' ? 'A' : 'B';
    const kind = pool === 'bSelf' ? 'self' : 'choice';
    for (const key of [`${stat.code}:${pool}`, `${stat.code}:${side}`]) taken.set(key, count(key) + 1);
    if (weakCodes.has(stat.code)) weakCount[side]++;
    const slot = slots.find(
      (item) => item.topicId === topicId && item.section === side && item.kind === kind,
    );
    if (slot) slot.count++;
    else slots.push({ section: side, kind, topicId, count: 1 });
  };
  /** 出題比率の高い分野を優先しつつ、割り当て済みの数で割って 1 分野への偏りを抑える */
  const fill = (stats: readonly PlannerCategoryStat[], pool: Pool, wanted: number): number => {
    const side = pool === 'aMcq' ? 'A' : 'B';
    let left = wanted;
    while (left > 0) {
      const open = stats.filter((stat) => room(stat, pool) > 0);
      if (!open.length) break;
      const score = (stat: PlannerCategoryStat): number =>
        stat.mockWeight / (count(`${stat.code}:${side}`) + 1);
      take(
        open.reduce((best, stat) => (score(stat) > score(best) ? stat : best)),
        pool,
      );
      left--;
    }
    return left;
  };
  /** 苦手分野には 1 問ずつ順に配る。選択式を先に使い、足りない分野だけ記述を使う */
  const spread = (pools: Partial<Record<Pool, number>>, limit: number): void => {
    for (let left = limit, progressed = true; left > 0 && progressed;) {
      progressed = false;
      for (const stat of weakStats) {
        const pool = (['aMcq', 'bMcq', 'bSelf'] as const).find(
          (name) => (pools[name] ?? 0) > 0 && room(stat, name) > 0,
        );
        if (!pool || left === 0) continue;
        take(stat, pool);
        pools[pool]!--;
        left--;
        progressed = true;
      }
    }
  };
  /** 残りをほかの分野で埋める。ほかの分野に在庫がないときだけ苦手分野を上限を超えて使う */
  const complete = (pool: Pool, wanted: number): number =>
    fill(weakStats, pool, fill(otherStats, pool, wanted));

  const a = { aMcq: part.a };
  spread(a, part.weakA);
  complete('aMcq', a.aMcq);

  const b = { bMcq: part.b - part.self, bSelf: part.self };
  const security = bank.categories.find(({ code }) => code === SECURITY_CODE);
  let securityCount = 0;
  if (security && part.b) {
    const pool = bank.securityBMcq > 0 ? 'bMcq' : bank.securityBSelf > 0 ? 'bSelf' : null;
    if (pool) {
      take(security, pool, SECURITY_TOPIC);
      b[pool]--;
      securityCount = 1;
    }
  }
  // 科目B のみで技術要素が苦手でないときは、必須の 1 問とほかの分野の枠を残すため 6 問までにする。
  const weakLimit = section === 'B' ? part.weakB - 1 : part.weakB - weakCount.B;
  spread(b, weakLimit);
  const missingSelf = complete('bSelf', b.bSelf);
  complete('bMcq', b.bMcq + missingSelf);

  const sum = (test: (slot: DeckSlot) => boolean): number =>
    slots.filter(test).reduce((total, slot) => total + slot.count, 0);
  return {
    section,
    slots,
    total: sum(() => true),
    a: sum((slot) => slot.section === 'A'),
    b: sum((slot) => slot.section === 'B'),
    self: sum((slot) => slot.kind === 'self'),
    weakA: weakCount.A,
    weakB: weakCount.B,
    security: securityCount,
  };
}

/** アプリの演習を始めるリンク。10 問・大分類だけに固定する */
export const planDeckHref = ({ section, weak }: DeckRequest): string =>
  `/#practice?section=${section}${weak.length ? `&topics=${weak.map(topicIdOf).join(',')}` : ''}&count=${DECK_SIZE}&src=plan`;

/** planDeckHref の逆。既存の問題指定（question=）があるときと、科目が不正なときは扱わない */
export function parsePlanHash(hash: string, topicIds: ReadonlyMap<string, unknown>): DeckRequest | null {
  if (!hash.startsWith('#practice?')) return null;
  const params = new URLSearchParams(hash.slice('#practice?'.length));
  const section = params.get('section');
  if (params.has('question') || params.get('src') !== 'plan') return null;
  if (section !== 'A' && section !== 'B' && section !== 'AB') return null;
  const topics = new Set((params.get('topics') ?? '').split(','));
  const weak = CODES.filter((code) => topics.has(topicIdOf(code)) && topicIds.has(topicIdOf(code)));
  return { section, weak: weak.length === CODES.length ? [] : weak };
}

/** 画面に出す 10 問の内訳。必ず実際の配分数から組み立てる */
export function describeDeck(spec: DeckSpec, weak: readonly PlannerCode[], bank: PlannerBankSummary): string {
  const stats = bank.categories.filter(({ code }) => weak.includes(code));
  const selfText = spec.self ? `（うち記述セルフ採点 ${spec.self}問を含む）` : '';
  const total = `計${spec.total}問`;
  if (spec.section === 'AB') {
    const weakA = spec.weakA ? `（うち苦手 ${spec.weakA}問）` : '';
    const details = [
      ...(spec.security ? ['必須セキュリティ含む'] : []),
      ...(spec.self ? [`うち記述セルフ採点 ${spec.self}問`] : []),
    ].join('・');
    return `科目A ${spec.a}問${weakA} + 科目B ${spec.b}問${details ? `（${details}）` : ''} = ${total}`;
  }
  const inB = spec.section === 'B';
  const missing = inB ? stats.filter(({ bMcq, bSelf }) => bMcq + bSelf === 0) : [];
  const note = missing.length
    ? `※${missing.map(({ code, title }) => `「${title}（L${code.slice(1)}）」`).join('')}は科目Bの収録がありません。`
    : '';
  const weakTotal = spec.weakA + spec.weakB;
  if (!weakTotal)
    return inB
      ? `${note}必須セキュリティ＋科目B収録分野 ${spec.total}問${selfText}を出題します。`
      : `模擬試験の出題比率に沿った全分野 ${spec.total}問を出題します。`;
  const names = stats.filter((stat) => !missing.includes(stat)).map(({ title }) => title);
  const securityIsWeak = inB && weak.includes(SECURITY_CODE);
  const label = `${names.length > 3 ? `${names.length}分野` : names.join('・')}${securityIsWeak ? '／必須セキュリティを含む' : ''}`;
  const rest = spec.total - weakTotal;
  const others = inB && !securityIsWeak ? '必須セキュリティ・他分野' : '他分野';
  return `${note}苦手（${label}）${weakTotal}問${rest ? ` + ${others} ${rest}問` : ''} = ${total}${selfText}`;
}

// ---- 計画 ----

export type PlanTarget = { subject: 'A' | 'B'; date: string; remainingDays: number };
export type PlanMode = 'normal' | 'dayOf' | 'closed';
export type PlanUrgency = 'critical' | 'focused' | 'steady';
export type CriticalReason = 'daysOnly' | 'hoursOnly' | 'both';
export type NotTodoItem = {
  tag: 'やめる' | '後回し';
  drop: string;
  /** drop が指す大分類。情報セキュリティを含む分野は決して入れない */
  dropTopics: string[];
  instead: string;
};
export type Milestone = { subject: 'A' | 'B'; start: string; end: string; title: string; action: string };
export type Plan = {
  input: PlannerInput;
  schedule: ApScheduleState;
  mode: PlanMode;
  targets: PlanTarget[];
  /** 終わった科目A を外して科目B の計画に切り替えた */
  switchedToB: boolean;
  studyMinutes: number;
  dailyQuestions: number;
  plannedQuestions: number;
  coveragePercent: number;
  urgency: PlanUrgency;
  criticalReason: CriticalReason | null;
  notTodo: NotTodoItem[];
  milestones: Milestone[];
  deck: DeckSpec;
  deckText: string;
  deckHref: string;
};

/** 1 問を解いて解説を読み直すまでの目安（分） */
const MINUTES_PER_QUESTION: Record<PlanLevel, number> = { start: 5, mid: 4, final: 3 };
const CRITICAL_DAYS = 14;
const CRITICAL_MINUTES = 20 * 60;
const FOCUSED_DAYS = 35;
const TOP_COUNT = 3;
const MAX_MILESTONES = 8;
const quote = (titles: readonly string[]): string => titles.map((title) => `「${title}」`).join('');
const percent = (ratio: number): number => Math.round(ratio * 100);

/** 模擬試験の出題比率が高い順の上位 3 分野 */
export function topCategories(bank: PlannerBankSummary): PlannerCategoryStat[] {
  return [...bank.categories].sort((x, y) => y.mockWeight - x.mockWeight).slice(0, TOP_COUNT);
}

function buildNotTodo(
  plan: Pick<Plan, 'input' | 'mode' | 'targets' | 'urgency' | 'criticalReason'>,
  bank: PlannerBankSummary,
): NotTodoItem[] {
  if (plan.mode === 'closed')
    return [
      {
        tag: 'やめる',
        drop: '終わった日程に合わせた詰め込みを続けること',
        dropTopics: [],
        instead: `収録${bank.totalQuestions}問の復習に切り替え、忘れかけた分野から解き直す。`,
      },
    ];
  if (plan.mode === 'dayOf')
    return [
      {
        tag: 'やめる',
        drop: '新しい分野や初見の難問に手を出すこと',
        dropTopics: [],
        instead: '今日の10問と、直近で間違えた問題の復習だけに絞る。',
      },
    ];
  const top = topCategories(bank);
  const topTitles = top.map(({ title }) => title).join('・');
  const topShare = `本アプリの模擬試験配分では、${topTitles}の${top.length}分野が出題の${percent(top.reduce((sum, { mockWeight }) => sum + mockWeight, 0))}%`;
  const reason = {
    daysOnly: '直近の目標日まで残り14日以下のため',
    hoursOnly: '総勉強時間が20時間に届かないため',
    both: '残り日数・総勉強時間とも限られるため',
  };
  const items: NotTodoItem[] = [
    plan.criticalReason
      ? {
          tag: 'やめる',
          drop: '新しい参考書や動画を増やし、ノートをまとめ直すこと',
          dropTopics: [],
          instead: `${reason[plan.criticalReason]}、問題演習と間違い直しだけに時間を使う。`,
        }
      : {
          tag: 'やめる',
          drop: '全分野を同じ時間ずつ均等に1周すること',
          dropTopics: [],
          instead:
            plan.urgency === 'focused'
              ? '残り5週間以内なので、出題比率の高い分野と苦手分野を先に2回解く。'
              : '出題比率の高い分野と苦手分野から始め、ほかの分野は間違えた問題だけを復習する。',
        },
  ];
  const protectedCodes = new Set<PlannerCode>([
    SECURITY_CODE,
    ...top.map(({ code }) => code),
    ...plan.input.weak,
  ]);
  const low = [...bank.categories]
    .filter(({ code }) => !protectedCodes.has(code))
    .sort((x, y) => x.mockWeight - y.mockWeight)
    .slice(0, plan.urgency === 'critical' ? 3 : 2);
  if (low.length && plan.targets.some(({ subject }) => subject === 'A'))
    items.push({
      tag: '後回し',
      drop: `科目Aの${low.map(({ title, mockWeight }) => `「${title}」（${percent(mockWeight)}%）`).join('')}で新しい論点を深追いすること`,
      dropTopics: low.map(({ topicId }) => topicId),
      instead: `${topShare}。ここと苦手分野を先に固める。`,
    });
  if (plan.targets.some(({ subject }) => subject === 'B'))
    items.push({
      tag: 'やめる',
      drop: '科目Bの11問すべてに手を広げること',
      dropTopics: [],
      instead:
        '必須の問1（情報セキュリティ）と、選ぶ4分野を先に決めて固定する。技術寄りなら「プログラミング・システムアーキテクチャ・ネットワーク・データベース」、マネジメント寄りなら「経営戦略・プロジェクトマネジメント・サービスマネジメント・システム監査」が候補。',
    });
  return items;
}

function buildMilestones(
  { input, mode, targets, schedule }: Pick<Plan, 'input' | 'mode' | 'targets' | 'schedule'>,
  bank: PlannerBankSummary,
): Milestone[] {
  if (mode !== 'normal')
    return [
      {
        subject: targets[0].subject,
        start: schedule.jstDate,
        end: schedule.jstDate,
        ...(mode === 'dayOf'
          ? { title: '試験当日の最終確認', action: '今日の10問と直近で間違えた問題の復習だけに絞る。' }
          : {
              title: '復習への切り替え',
              action: `収録${bank.totalQuestions}問を復習に使い、間違えた問題は翌日以降に解き直す。`,
            }),
      },
    ];
  const focus = [
    ...new Set([
      ...bank.categories.filter(({ code }) => input.weak.includes(code)).map(({ title }) => title),
      ...topCategories(bank).map(({ title }) => title),
    ]),
  ];
  const first: Record<PlanLevel, [string, string]> = {
    start: ['土台づくり', `${quote(focus.slice(0, 3))}を10問ずつ解き、つまずいた分野を苦手に加える。`],
    mid: ['弱点の洗い出し', 'ミニ模擬（20問）で現在地を測り、正答率60%未満の分野から解き直す。'],
    final: ['実戦の確認', '80問の模擬試験を時間どおりに解き、間違えた問題だけを解き直す。'],
  };
  const middleB: [string, string][] = [
    ['選ぶ4分野の固定', '事例の選択式を分野ごとに解き、得点しやすい4分野に決めて広げない。'],
    ['記述の型づくり', '記述セルフ採点で、設問の条件と本文の根拠をそろえて短く書く練習をする。'],
  ];
  const describe = (subject: 'A' | 'B', index: number, total: number): [string, string] => {
    if (index === total - 1)
      return subject === 'A'
        ? ['直前の仕上げ', '新しい分野は増やさず、模擬試験と直近で間違えた問題の復習に絞る。']
        : ['直前の仕上げ', '決めた4分野と情報セキュリティの記述セルフ採点、間違い直しに絞る。'];
    if (index === 0)
      return subject === 'A'
        ? first[input.lvl]
        : ['必須の情報セキュリティ', '問1に備え、攻撃の手口・ログの兆候・恒久対策を事例で結び付ける。'];
    if (subject === 'B') return middleB[(index - 1) % middleB.length];
    const title = focus[(index - 1) % focus.length];
    return [`重点: ${title}`, `「${title}」を優先して解き、間違えた問題は翌日に復習する。`];
  };
  // 科目A の目標日の翌日から、科目B だけに専念する期間へ切り替える。
  const limit = targets.length > 1 ? [5, 3] : [MAX_MILESTONES];
  let start = schedule.jstDate;
  return targets.flatMap(({ subject, date }, order) => {
    const days = diffCalendarDays(date, start) + 1;
    const total = Math.min(limit[order], Math.ceil(days / 7));
    const from = start;
    start = addDays(date, 1);
    return Array.from({ length: total }, (_, index) => {
      const [title, action] = describe(subject, index, total);
      const label = subject === 'B' && order > 0 && index === 0 ? '科目B 専念フェーズ' : `科目${subject}`;
      return {
        subject,
        start: addDays(from, Math.floor((index * days) / total)),
        end: addDays(from, Math.floor(((index + 1) * days) / total) - 1),
        title: `${label}: ${title}`,
        action,
      };
    });
  });
}

/** 入力と現在時刻から計画の全体を作る。割り算の分母に残り日数を使わないため、0 日でも値は有限になる */
export function buildPlan(input: PlannerInput, now: Date, bank: PlannerBankSummary): Plan {
  const schedule = evaluateApSchedule(now);
  const aClosed = schedule.subjectA === 'closed';
  const switchedToB = aClosed && input.exam !== 'b';
  const target = (subject: 'A' | 'B', date: string): PlanTarget => ({
    subject,
    date,
    remainingDays: remainingDaysUntil(date, schedule.jstDate),
  });
  const targets = [
    ...(input.exam !== 'b' && !aClosed ? [target('A', input.date)] : []),
    ...(input.exam === 'b'
      ? [target('B', input.date)]
      : input.exam === 'both' || aClosed
        ? [target('B', input.bdate)]
        : []),
  ];
  const nearest = targets[0].remainingDays;
  const lastDays = targets.at(-1)!.remainingDays;
  const mode: PlanMode = schedule.subjectB === 'closed' ? 'closed' : lastDays === 0 ? 'dayOf' : 'normal';
  // 当日と期間の終了後は、今日 1 日分だけを示す。
  const studyDays = mode === 'normal' ? lastDays : 1;
  const studyMinutes = studyDays * input.min;
  const dailyQuestions =
    mode === 'normal' ? Math.floor(input.min / MINUTES_PER_QUESTION[input.lvl]) : DECK_SIZE;
  const plannedQuestions = dailyQuestions * studyDays;
  const fewDays = nearest <= CRITICAL_DAYS;
  const fewHours = studyMinutes < CRITICAL_MINUTES;
  const criticalReason = fewDays && fewHours ? 'both' : fewDays ? 'daysOnly' : fewHours ? 'hoursOnly' : null;
  const urgency = criticalReason ? 'critical' : nearest <= FOCUSED_DAYS ? 'focused' : 'steady';
  const request: DeckRequest = {
    section: aClosed || input.exam === 'b' ? 'B' : input.exam === 'a' ? 'A' : 'AB',
    weak: input.weak,
  };
  const deck = planDeckSpec(request, bank);
  const base = { input, schedule, mode, targets, urgency, criticalReason } as const;
  return {
    ...base,
    switchedToB,
    studyMinutes,
    dailyQuestions,
    plannedQuestions,
    coveragePercent: bank.totalQuestions ? Math.floor((plannedQuestions * 100) / bank.totalQuestions) : 0,
    notTodo: buildNotTodo(base, bank),
    milestones: buildMilestones(base, bank),
    deck,
    deckText: describeDeck(deck, input.weak, bank),
    deckHref: planDeckHref(request),
  };
}

/** 小数第 1 位までの時間。端数は切り捨てる */
export const formatHours = (minutes: number): string => `${Math.floor(minutes / 6) / 10}時間`;

/** X に投稿する文面。個人を特定する情報は入れない */
export function buildShareText(plan: Plan, url: string): string {
  const lead =
    plan.mode === 'closed'
      ? '最後の応用情報（2026年度後期）の復習計画を作りました。'
      : plan.mode === 'dayOf'
        ? '最後の応用情報、いよいよ当日。今日の10問で最終確認します。'
        : `最後の応用情報まで、${plan.targets.map(({ subject, remainingDays }) => `科目${subject} あと${remainingDays}日`).join('・')}。1日${plan.input.min}分で計${formatHours(plan.studyMinutes)}、「やらないこと」から決めました。`;
  return `${lead}\n※IPA とは無関係の独立したプロジェクトのオリジナル問題です\n${url}`;
}
export const shareIntentUrl = (text: string): string =>
  `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
