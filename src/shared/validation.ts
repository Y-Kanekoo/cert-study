import { isCorrectChoice } from './grading';
import type { Attempt, Mode, Question, Session } from './types';

/** 継承プロパティへの書き込みに使われうる名前。ID としても JSON のキーとしても受け付けない */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value) && !FORBIDDEN_KEYS.has(value);
}

/** POST /api/import が 1 回に受け付ける件数 */
export const IMPORT_LIMITS = { attempts: 5000, sessions: 1000 } as const;

const MODES: readonly unknown[] = ['practice', 'review', 'retention', 'mock'] satisfies Mode[];
const GAP_DAYS: readonly unknown[] = [3, 7, 14, 30];

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function isDateString(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
export function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}
export const isGapDays = (value: unknown): value is number => GAP_DAYS.includes(value);

/** 問題の内容に依存しない項目の検証 */
export function hasAttemptFields(value: unknown): value is Attempt {
  return (
    isObject(value) &&
    typeof value.questionId === 'string' &&
    MODES.includes(value.mode) &&
    typeof value.correct === 'boolean' &&
    isIntegerIn(value.elapsedMs, 0, 86400000) &&
    isDateString(value.createdAt) &&
    (value.lowConfidence === undefined || typeof value.lowConfidence === 'boolean')
  );
}
/** 選択・自己採点・正誤が、現在の問題の形式と正答に合うか */
export function matchesQuestion(attempt: Attempt, question: Question): boolean {
  const { choice, selfScore, correct } = attempt;
  if (question.type === 'self')
    return isIntegerIn(selfScore, 0, 2) && correct === selfScore >= 1 && choice == null;
  const max = question.type === 'mcq' ? 3 : (1 << (question.choices?.length ?? 0)) - 1;
  return (
    (choice === null || isIntegerIn(choice, 0, max)) &&
    correct === isCorrectChoice(question, choice) &&
    selfScore == null
  );
}
export function validateAttempt(value: unknown, questions: ReadonlyMap<string, Question>): value is Attempt {
  if (!hasAttemptFields(value)) return false;
  const question = questions.get(value.questionId);
  return (
    !!question &&
    matchesQuestion(value, question) &&
    (value.mode === 'retention' ? isGapDays(value.gapDays) : value.gapDays == null)
  );
}
/** 模擬試験が現在の設定にあるかを除く検証 */
export function hasSessionFields(value: unknown): value is Session {
  return (
    isObject(value) &&
    (value.kind === 'practice' || value.kind === 'mock') &&
    (value.mockId == null || typeof value.mockId === 'string') &&
    isDateString(value.startedAt) &&
    isDateString(value.finishedAt) &&
    isIntegerIn(value.total, 0, 1000) &&
    isIntegerIn(value.correct, 0, value.total) &&
    typeof value.scoreRatio === 'number' &&
    value.scoreRatio >= 0 &&
    value.scoreRatio <= 1 &&
    Math.abs(value.scoreRatio - (value.total ? value.correct / value.total : 0)) < 0.0001 &&
    (value.passed == null || typeof value.passed === 'boolean') &&
    isObject(value.detail)
  );
}
export function validateSession(value: unknown, mockExams: readonly { id: string }[]): value is Session {
  return (
    hasSessionFields(value) &&
    (value.mockId == null || mockExams.some((config) => config.id === value.mockId))
  );
}

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** 実在する日時だけをミリ秒に直す。Date.parse は 2 月 30 日を翌月へ繰り越すため、暦日も確かめる */
function parseIso(value: unknown): number | null {
  const match = typeof value === 'string' ? ISO_TIMESTAMP.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = match.slice(1, 4).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return null;
  const ms = Date.parse(match[0]);
  return Number.isFinite(ms) ? ms : null;
}
/** 取り込むファイルの日時を検証し、UTC 表記にそろえる。1970 年より前と 24 時間以上先は拒否する */
export function parseStrictIsoTimestamp(value: unknown, nowMs = Date.now()): string | null {
  const ms = parseIso(value);
  return ms !== null && ms >= 0 && ms <= nowMs + 86400000 ? new Date(ms).toISOString() : null;
}
/**
 * 既存の記録を比較するための UTC 表記。検証はしない。
 * 端末の時計がずれた未来の日時も変換し、読めない値は別の記録と混ざらないよう元のまま返す。
 */
export function normalizeIso(value: string): string {
  const ms = parseIso(value);
  return ms === null ? value : new Date(ms).toISOString();
}
