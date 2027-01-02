import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  AP_SCHEDULE,
  describeSchedule,
  diffCalendarDays,
  evaluateApSchedule,
  formatApplicationRange,
  formatDate,
  formatRange,
  isCalendarDate,
  jstDateOf,
  remainingDaysUntil,
  SCHEDULE_TEXT,
  scheduleVersion,
  type WindowState,
} from '../src/shared/ap-schedule';
import type { ExamResources } from '../src/shared/resources';

const at = (text: string): Date => new Date(`${text}+09:00`);
const state = (text: string) => evaluateApSchedule(at(text));

describe('日本時間の暦日', () => {
  it('UTC の日付が変わる前後でも、日本の暦日を返す', () => {
    expect(jstDateOf(new Date('2027-02-19T14:59:59.999Z'))).toBe('2027-02-19');
    expect(jstDateOf(new Date('2027-02-19T15:00:00.000Z'))).toBe('2027-02-20');
    expect(jstDateOf(new Date('2026-12-31T15:00:00.000Z'))).toBe('2027-01-01');
  });
  it('固定の時差で求めた結果が、タイムゾーン情報を使う Intl と一致する', () => {
    const intl = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', dateStyle: 'short' });
    for (let hour = 0; hour < 24 * 400; hour++) {
      const date = new Date(Date.UTC(2026, 11, 1, hour, 59, 59));
      expect(jstDateOf(date)).toBe(intl.format(date));
    }
  });
  it('実在する暦日だけを認める', () => {
    for (const date of ['2027-02-28', '2028-02-29', '2027-12-31']) expect(isCalendarDate(date)).toBe(true);
    for (const date of [
      '2027-02-29',
      '2027-02-30',
      '2027-13-01',
      '2027-00-10',
      '2027-04-31',
      '2027-2-3',
      '2027-02-03T00:00',
      ' 2027-02-03',
      '2027-02-03\n',
      '0001-01-01x',
      '__proto__',
      '',
      null,
      undefined,
      20270203,
    ])
      expect(isCalendarDate(date), String(date)).toBe(false);
  });
  it('日数の差を月と年をまたいで数え、過ぎた日は 0 にする', () => {
    expect(diffCalendarDays('2027-03-15', '2027-01-10')).toBe(64);
    expect(diffCalendarDays('2027-01-01', '2026-12-31')).toBe(1);
    expect(remainingDaysUntil('2027-02-19', '2027-01-10')).toBe(40);
    expect(remainingDaysUntil('2027-02-19', '2027-02-19')).toBe(0);
    expect(remainingDaysUntil('2027-02-19', '2027-03-16')).toBe(0);
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
  });
});

describe('申込・科目A・科目B の独立した 3 状態', () => {
  it.each<[string, WindowState, WindowState, WindowState, WindowState]>([
    ['2027-01-27T09:59:59.999', 'before', 'before', 'before', 'before'],
    ['2027-01-27T10:00:00', 'open', 'before', 'before', 'before'],
    ['2027-02-05T23:59:59.999', 'open', 'before', 'before', 'before'],
    ['2027-02-06T00:00:00', 'open', 'open', 'before', 'before'],
    ['2027-02-16T16:59:59.999', 'open', 'open', 'before', 'before'],
    ['2027-02-16T17:00:00', 'closed', 'open', 'before', 'before'],
    ['2027-02-19T23:59:59.999', 'closed', 'open', 'before', 'before'],
    ['2027-02-20T00:00:00', 'closed', 'closed', 'before', 'before'],
    ['2027-03-02T23:59:59.999', 'closed', 'closed', 'before', 'before'],
    ['2027-03-03T00:00:00', 'closed', 'closed', 'open', 'before'],
    ['2027-03-15T23:59:59.999', 'closed', 'closed', 'open', 'before'],
    ['2027-03-16T00:00:00', 'closed', 'closed', 'closed', 'before'],
    ['2027-03-27T00:00:00', 'closed', 'closed', 'closed', 'open'],
    ['2027-03-28T00:00:00', 'closed', 'closed', 'closed', 'closed'],
  ])('%s', (now, application, subjectA, subjectB, special) => {
    expect(state(now)).toEqual({
      jstDate: now.slice(0, 10),
      application,
      subjectA,
      subjectB,
      specialExam: { date: '2027-03-27', state: special },
    });
  });
  it('版は日付の変わり目と申込の開始・締切で変わり、同じ日の中では変わらない', () => {
    const version = (now: string): string => scheduleVersion(state(now));
    expect(version('2027-01-27T09:59:59')).toBe('2027-01-27-before');
    expect(version('2027-01-27T10:00:00')).toBe('2027-01-27-open');
    expect(version('2027-02-16T16:59:59')).toBe('2027-02-16-open');
    expect(version('2027-02-16T17:00:00')).toBe('2027-02-16-closed');
    expect(version('2027-02-19T00:00:00')).toBe(version('2027-02-19T23:59:59'));
    expect(version('2027-02-19T23:59:59')).not.toBe(version('2027-02-20T00:00:00'));
  });
});

describe('日程の文言', () => {
  it('日付・期間・時刻を曜日つきで示す', () => {
    expect(formatDate('2027-02-06')).toBe('2月6日（土）');
    expect(formatDate('2027-02-06', true)).toBe('2027年2月6日（土）');
    expect(formatRange('2027-02-06', '2027-02-19')).toBe('2027年2月6日（土）〜2月19日（金）');
    expect(formatRange('2027-03-27', '2027-03-27')).toBe('2027年3月27日（土）');
    expect(formatApplicationRange(AP_SCHEDULE.applicationStart, AP_SCHEDULE.applicationEnd)).toBe(
      '2027年1月27日（水）10:00〜2月16日（火）17:00',
    );
  });
  it('最終日と開始日は「本日」と書き、特別措置試験の注記をどの日にも添える', () => {
    const lines = (now: string): string => describeSchedule(state(now)).lines.join('\n');
    expect(describeSchedule(state('2027-01-27T09:00:00')).headline).toContain('申込受付は本日 10:00 開始');
    expect(lines('2027-02-16T12:00:00')).toContain('17:00・本日）');
    expect(lines('2027-02-19T12:00:00')).toContain('最終日 2月19日（金）は本日');
    expect(lines('2027-03-27T12:00:00')).toContain('本日が実施予定日です。');
    expect(lines('2027-03-28T12:00:00')).toContain('実施予定日を過ぎました。');
    for (let day = 0; day < 120; day++) {
      const date = addDays('2026-12-20', day);
      const { headline, lines: all } = describeSchedule(state(`${date}T12:00:00`));
      expect(all).toHaveLength(4);
      expect(all[3]).toContain(SCHEDULE_TEXT.specialExamNote);
      expect(`${headline}\n${all.join('\n')}`, date).not.toMatch(/NaN|undefined|null|-\d+日|あと0日/);
    }
  });
});

describe('コードと resources.json の一致（S7）', () => {
  const resources = JSON.parse(readFileSync('content/ap/resources.json', 'utf8')) as ExamResources;
  const schedule = resources.examSchedule!;
  it('日時・日付・出典がすべて一致する', () => {
    expect({
      applicationStart: schedule.applicationStart,
      applicationEnd: schedule.applicationEnd,
      sessions: schedule.sessions.map(({ start, end }) => ({ start, end })),
      specialExamDate: schedule.specialExam.date,
      sourceUrl: schedule.sourceUrl,
      sourceLabel: schedule.sourceLabel,
    }).toEqual({
      applicationStart: AP_SCHEDULE.applicationStart,
      applicationEnd: AP_SCHEDULE.applicationEnd,
      sessions: [AP_SCHEDULE.subjectA, AP_SCHEDULE.subjectB],
      specialExamDate: AP_SCHEDULE.specialExamDate,
      sourceUrl: SCHEDULE_TEXT.sourceUrl,
      sourceLabel: SCHEDULE_TEXT.sourceLabel,
    });
    expect(schedule.sessions.map(({ label }) => label.slice(0, 3))).toEqual(['科目A', '科目B']);
  });
  it('特別措置試験の注記に書いた日付も一致する', () => {
    const dates = (text: string): string[] => (text.match(/\d+\/\d+/g) ?? []).sort();
    expect(dates(SCHEDULE_TEXT.specialExamNote)).toEqual(dates(schedule.specialExam.note));
    expect(dates(SCHEDULE_TEXT.specialExamNote)).toEqual(['1/12', '1/15', '1/22', '1/29', '1/6']);
    const [year, month, day] = AP_SCHEDULE.specialExamDate.split('-').map(Number);
    expect(SCHEDULE_TEXT.specialExamNote).toContain(`${year}年${month}月${day}日`);
  });
});
