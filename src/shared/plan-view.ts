import {
  AP_SCHEDULE,
  describeSchedule,
  formatApplicationRange,
  formatDate,
  formatRange,
  SCHEDULE_TEXT,
  type ApScheduleState,
} from './ap-schedule';
import { formatHours, type Plan, type PlannerBankSummary } from './planner';

// 計画の画面を 1 つのテンプレートから作る。SSR は文字列、ブラウザは DOM に直すため、両者の表示は必ず一致する。
// 文字列は必ず文字として扱い、HTML として解釈させる経路を持たない。
export type ViewNode = string | ViewElement;
export type ViewElement = { tag: string; attributes: Record<string, string>; children: ViewNode[] };

export const h = (
  tag: string,
  attributes: Record<string, string> = {},
  ...children: ViewNode[]
): ViewElement => ({ tag, attributes, children });

const external = { target: '_blank', rel: 'noopener noreferrer' };

/** 申込・科目A・科目B の現在の状態。属性は画面の検査に使う */
export function scheduleStatusView(state: ApScheduleState): ViewElement {
  const { headline, lines } = describeSchedule(state);
  return h(
    'div',
    {
      class: 'schedule-status',
      'data-application': state.application,
      'data-subject-a': state.subjectA,
      'data-subject-b': state.subjectB,
    },
    h('p', {}, h('strong', {}, headline)),
    h('ul', {}, ...lines.map((line) => h('li', {}, line))),
  );
}

export type ScheduleRow = readonly [label: string, text: string];
export const scheduleTableView = (rows: readonly ScheduleRow[]): ViewElement =>
  h(
    'table',
    { class: 'schedule-table' },
    h(
      'tbody',
      {},
      ...rows.map(([label, text]) => h('tr', {}, h('th', { scope: 'row' }, label), h('td', {}, text))),
    ),
  );
export const planScheduleRows = (): ScheduleRow[] => [
  ['申込受付', formatApplicationRange(AP_SCHEDULE.applicationStart, AP_SCHEDULE.applicationEnd)],
  ['科目A（CBT 方式）', formatRange(AP_SCHEDULE.subjectA.start, AP_SCHEDULE.subjectA.end)],
  ['科目B（CBT 方式）', formatRange(AP_SCHEDULE.subjectB.start, AP_SCHEDULE.subjectB.end)],
  ['特別措置試験', `${formatRange(AP_SCHEDULE.specialExamDate, AP_SCHEDULE.specialExamDate)}（予定）`],
];

const kpi = (name: string, label: string, value: string, note: string): ViewElement =>
  h(
    'div',
    { class: 'card', 'data-kpi': name },
    h('span', {}, label),
    h('strong', {}, value),
    h('small', { class: 'muted' }, note),
  );

function summaryView(plan: Plan, bank: PlannerBankSummary): ViewElement {
  const { input, mode, targets } = plan;
  const notices = [
    ...(mode === 'closed'
      ? ['2026年度後期の CBT 方式の試験期間は終了しました。計画を復習用に切り替えています。']
      : plan.switchedToB
        ? ['科目A（CBT 方式）の期間が終わったため、科目B だけの計画に切り替えています。']
        : []),
    ...(mode === 'dayOf'
      ? ['目標日の当日です。当日の最終確認だけに絞ります。']
      : targets.length > 1 && targets[0].remainingDays === 0
        ? ['科目A は今日が目標日です。今日は最終確認に絞り、明日から科目B に専念します。']
        : []),
  ];
  const today = mode === 'dayOf' ? '当日の最終確認モード' : '復習モード';
  return h(
    'section',
    { class: 'panel' },
    h('h2', {}, '計画のまとめ'),
    ...notices.map((notice) => h('p', { class: 'plan-notice' }, notice)),
    h(
      'div',
      { class: 'plan-kpis' },
      ...targets.map(({ subject, date, remainingDays }) =>
        kpi(
          `days-${subject.toLowerCase()}`,
          `科目${subject} の目標日まで`,
          `${remainingDays}日`,
          formatDate(date),
        ),
      ),
      mode === 'normal'
        ? kpi('hours', '確保できる勉強時間', formatHours(plan.studyMinutes), `1日${input.min}分の合計`)
        : kpi('hours', '今日の勉強時間', formatHours(plan.studyMinutes), `${input.min}分`),
      mode === 'normal'
        ? kpi('daily', '1日の目安', `${plan.dailyQuestions}問`, '解説の読み直しを含む')
        : kpi('daily', '今日の目安', `${plan.dailyQuestions}問`, today),
      kpi(
        'coverage',
        '解ける問題数の見込み',
        `${plan.plannedQuestions}問`,
        `収録${bank.totalQuestions}問の${plan.coveragePercent}%`,
      ),
    ),
  );
}

function notTodoView(plan: Plan): ViewElement {
  return h(
    'section',
    { class: 'panel', id: 'not-todo' },
    h('h2', {}, 'やらないこと'),
    h('p', { class: 'muted' }, '限られた時間で合格点に届かせるため、先に手放すことを決めます。'),
    h(
      'ul',
      { class: 'guide-cards' },
      ...plan.notTodo.map(({ tag, drop, dropTopics, instead }) =>
        h(
          'li',
          { class: 'guide-card' },
          h(
            'p',
            { class: 'plan-drop' },
            h('span', { class: 'plan-tag tag-later' }, tag),
            h('strong', { 'data-drop': dropTopics.join(',') }, drop),
          ),
          h('p', {}, h('span', { class: 'plan-tag tag-first' }, '優先'), instead),
        ),
      ),
    ),
  );
}

function deckView(plan: Plan): ViewElement {
  const { deck } = plan;
  return h(
    'section',
    { class: 'panel', id: 'deck' },
    h('h2', {}, '今日の10問'),
    h('p', { id: 'deck-summary' }, plan.deckText),
    ...(deck.security
      ? [
          h(
            'p',
            {},
            h('span', { class: 'plan-tag tag-must' }, '必須'),
            '科目B の問1にあたる情報セキュリティを必ず出題します。',
          ),
        ]
      : []),
    h('p', { class: 'muted' }, '直近で間違えた問題、まだ解いていない問題、解いた問題の順に選びます。'),
    ...(deck.self ? [h('p', { id: 'deck-self' }, `記述セルフ採点 ${deck.self} 問を含みます`)] : []),
    h(
      'div',
      { class: 'actions' },
      h('a', { class: 'btn', id: 'start-deck', href: plan.deckHref }, '今日の10問を始める'),
      h('a', { class: 'btn secondary', href: '/#mock' }, '模擬試験を開く'),
      h('a', { class: 'btn secondary', href: '/guide' }, '試験ガイドを見る'),
    ),
  );
}

function roadmapView(plan: Plan, bank: PlannerBankSummary): ViewElement {
  return h(
    'section',
    { class: 'panel', id: 'roadmap' },
    h('h2', {}, plan.mode === 'closed' ? 'これからの進め方' : '試験日までの進め方'),
    h(
      'ol',
      { class: 'plan-roadmap' },
      ...plan.milestones.map(({ start, end, title, action }) =>
        h(
          'li',
          {},
          h(
            'p',
            { class: 'muted' },
            start === end ? formatDate(start) : `${formatDate(start)}〜${formatDate(end)}`,
          ),
          h('h3', {}, title),
          h('p', {}, action),
        ),
      ),
    ),
    ...(plan.mode === 'closed'
      ? [
          h(
            'p',
            {},
            h('a', { href: SCHEDULE_TEXT.sourceUrl, ...external }, 'IPA の試験日程を確認する'),
            ...(bank.sibling
              ? ['　姉妹アプリ: ', h('a', { href: bank.sibling.url, rel: 'noopener' }, bank.sibling.name)]
              : []),
          ),
        ]
      : []),
  );
}

/** 入力に応じて変わる部分のすべて。順番は「まとめ → やらないこと → 今日の10問 → 進め方」 */
export const planOutputView = (plan: Plan, bank: PlannerBankSummary): ViewElement[] => [
  summaryView(plan, bank),
  notTodoView(plan),
  deckView(plan),
  roadmapView(plan, bank),
];

/** 読み上げソフトに知らせる、更新後の要点 */
export const planAnnouncement = (plan: Plan): string =>
  `計画を更新しました。${plan.targets.map(({ subject, remainingDays }) => `科目${subject} まで${remainingDays}日`).join('、')}、1日の目安は${plan.dailyQuestions}問です。`;
