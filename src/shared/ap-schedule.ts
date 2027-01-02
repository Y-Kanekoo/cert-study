// 2026年度後期（最終回）の応用情報技術者試験の日程。IPA の公表内容は content/ap/resources.json にも載せ、
// 両者が一致することを単体テストで確かめる。現在時刻は必ず引数で受け取る。
export type WindowState = 'before' | 'open' | 'closed';
type DateRange = { readonly start: string; readonly end: string };

export const AP_SCHEDULE = {
  applicationStart: '2027-01-27T10:00:00+09:00',
  applicationEnd: '2027-02-16T17:00:00+09:00',
  subjectA: { start: '2027-02-06', end: '2027-02-19' },
  subjectB: { start: '2027-03-03', end: '2027-03-15' },
  specialExamDate: '2027-03-27',
} as const;
/** 表示用の文言は分けて持ち、計算だけを使うアプリ本体には同梱しない */
export const SCHEDULE_TEXT = {
  specialExamNote:
    '特別措置試験（2027年3月27日予定）は CBT 方式と申請・申込日程が異なります（申請 1/6〜1/22・点字 1/15 まで、申込 1/12〜1/29）。',
  sourceUrl: 'https://www.ipa.go.jp/shiken/2026/r08kou_exam.html',
  sourceLabel: 'IPA: 令和8年度後期試験について（受験申込み）',
} as const;

/** 申込・科目A・科目B は期間が重なるため、1 つの段階にまとめず別々に持つ */
export type ApScheduleState = {
  jstDate: string;
  application: WindowState;
  subjectA: WindowState;
  subjectB: WindowState;
  /** CBT 方式とは申請・申込の日程が違うため、表示では必ず注記を添える */
  specialExam: { date: string; state: WindowState };
};

const DAY_MS = 86_400_000;
const WEEKDAYS = '日月火水木金土';

/** 日本標準時の暦日。夏時間がないため、固定の時差で求めれば実行環境の言語設定に左右されない */
export const jstDateOf = (now: Date): string =>
  new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);

/** 実在する暦日だけを認める。Date は 2 月 30 日を翌月へ繰り越すため、UTC で往復させて比べる */
export function isCalendarDate(value: unknown): value is string {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
export const diffCalendarDays = (target: string, from: string): number =>
  Math.round((Date.parse(target) - Date.parse(from)) / DAY_MS);
/** 過ぎた日を指定されても負数にしない */
export const remainingDaysUntil = (target: string, jstDate: string): number =>
  Math.max(0, diffCalendarDays(target, jstDate));
export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

const dateState = (date: string, { start, end }: DateRange): WindowState =>
  date < start ? 'before' : date > end ? 'closed' : 'open';

export function evaluateApSchedule(now: Date): ApScheduleState {
  const jstDate = jstDateOf(now);
  const { specialExamDate } = AP_SCHEDULE;
  const time = now.getTime();
  return {
    jstDate,
    application:
      time < Date.parse(AP_SCHEDULE.applicationStart)
        ? 'before'
        : time < Date.parse(AP_SCHEDULE.applicationEnd)
          ? 'open'
          : 'closed',
    subjectA: dateState(jstDate, AP_SCHEDULE.subjectA),
    subjectB: dateState(jstDate, AP_SCHEDULE.subjectB),
    specialExam: {
      date: specialExamDate,
      state: dateState(jstDate, { start: specialExamDate, end: specialExamDate }),
    },
  };
}
/** 日程に左右される HTML の版。日付の変わり目と申込の開始・締切で必ず変わる */
export const scheduleVersion = ({ jstDate, application }: ApScheduleState): string =>
  `${jstDate}-${application}`;

/** 「2月6日（土）」。withYear を付けると「2027年2月6日（土）」 */
export function formatDate(date: string, withYear = false): string {
  const [year, month, day] = date.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(Date.parse(date)).getUTCDay()];
  return `${withYear ? `${year}年` : ''}${month}月${day}日（${weekday}）`;
}
export const formatRange = (start: string, end: string): string =>
  start === end ? formatDate(start, true) : `${formatDate(start, true)}〜${formatDate(end)}`;
/** 日本時間で書いた日時（+09:00）の時刻をそのまま使う */
const formatMoment = (value: string, withYear = false): string =>
  `${formatDate(value.slice(0, 10), withYear)}${value.slice(11, 16)}`;
export const formatApplicationRange = (start: string, end: string): string =>
  `${formatMoment(start, true)}〜${formatMoment(end)}`;

/** 日程の状態を、見出しと説明に直す。/guide と /plan で同じ文言を使う */
export function describeSchedule(state: ApScheduleState): { headline: string; lines: string[] } {
  const until = (date: string): number => remainingDaysUntil(date, state.jstDate);
  const openDays = until(AP_SCHEDULE.applicationStart.slice(0, 10));
  const closeDays = until(AP_SCHEDULE.applicationEnd.slice(0, 10));
  const deadline = formatMoment(AP_SCHEDULE.applicationEnd, true);
  const application = {
    before: {
      short: openDays ? `申込開始まであと${openDays}日` : '申込受付は本日 10:00 開始',
      long: `申込受付は ${formatMoment(AP_SCHEDULE.applicationStart, true)} に始まります（${openDays ? `あと${openDays}日` : '本日'}）。`,
    },
    open: {
      short: '申込受付中',
      long: `申込受付中です（締切 ${deadline}・${closeDays ? `あと${closeDays}日` : '本日'}）。`,
    },
    closed: { short: '申込受付は終了', long: `申込受付は ${deadline} に締め切られました。` },
  }[state.application];
  const subject = (name: string, { start, end }: DateRange, window: WindowState) => {
    const startDays = until(start);
    const endDays = until(end);
    return {
      before: {
        short: `${name} 開始まであと${startDays}日`,
        long: `${name} の実施期間は ${formatDate(start)}〜${formatDate(end)}です（開始まであと${startDays}日）。`,
      },
      open: {
        short: `${name} 実施期間中`,
        long: `${name} の実施期間中です（最終日 ${formatDate(end)}${endDays ? `まであと${endDays}日` : 'は本日'}）。`,
      },
      closed: {
        short: `${name} は終了`,
        long: `${name}（CBT 方式）の実施期間は ${formatDate(end)}で終了しました。`,
      },
    }[window];
  };
  const subjectA = subject('科目A', AP_SCHEDULE.subjectA, state.subjectA);
  const subjectB = subject('科目B', AP_SCHEDULE.subjectB, state.subjectB);
  const special = { before: '', open: '本日が実施予定日です。', closed: '実施予定日を過ぎました。' }[
    state.specialExam.state
  ];
  return {
    headline:
      state.subjectB === 'closed'
        ? '2026年度後期の CBT 方式の試験期間は終了しました'
        : state.subjectB === 'open'
          ? subjectB.short
          : state.subjectA === 'closed'
            ? `${subjectA.short}・${subjectB.short}`
            : `${application.short}・${subjectA.short}`,
    lines: [application.long, subjectA.long, subjectB.long, `${SCHEDULE_TEXT.specialExamNote}${special}`],
  };
}
