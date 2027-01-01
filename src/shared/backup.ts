import { applyAttempts } from './study';
import {
  emptyProgress,
  type Attempt,
  type ExamId,
  type Progress,
  type Question,
  type RetentionCheck,
  type Session,
} from './types';
import {
  FORBIDDEN_KEYS,
  hasAttemptFields,
  hasSessionFields,
  isGapDays,
  isIntegerIn,
  isObject,
  isSafeId,
  matchesQuestion,
  normalizeIso,
  parseStrictIsoTimestamp,
} from './validation';

/** 端末への復元の上限。長く使った履歴を戻せるよう、取り込み API の上限とは分ける */
export const RESTORE_LIMITS = {
  bytes: 10 * 1024 * 1024,
  attempts: 50_000,
  sessions: 10_000,
  bookmarks: 5_000,
} as const;
const MAX_DEPTH = 6;
const MAX_DETAIL_DEPTH = 4;
const MAX_DETAIL_BYTES = 16_384;

/** 書き出しファイルの形式。付加情報のない旧形式（/api/progress の応答そのまま）も復元できる */
export type ProgressBackup = Progress & {
  schemaVersion?: 1;
  exam?: ExamId;
  source?: 'local' | 'server';
  bookmarks?: string[];
};
export type RestoreMode = 'replace' | 'merge';
export type RestoreSkippedCounts = {
  unknownQuestionAttempts: number;
  answerMismatchAttempts: number;
  unknownMockSessions: number;
  unknownBookmarks: number;
};
export type RestoreContext = {
  exam: ExamId;
  questions: readonly Question[];
  mockExams: readonly { id: string }[];
  nowMs?: number;
};
export type RestoreData = {
  attempts: Attempt[];
  sessions: Session[];
  /** 旧形式のファイルにはない。その場合は現在のブックマークを変えない */
  bookmarks?: string[];
  skipped: RestoreSkippedCounts;
  /** サーバー保存の履歴には「自信なし」の記録がなく、復習予定が変わりうる */
  serverOrigin: boolean;
};
export type RestorePlan = { progress: Progress; bookmarks?: string[]; addedAttempts: number };

/** 利用者にそのまま示せる理由を持つ失敗 */
export class RestoreError extends Error {}
function reject(reason: string): never {
  throw new RestoreError(`バックアップを復元できません: ${reason}`);
}

/** 深すぎる値と、継承プロパティを書き換えうるキーを拒否する */
function assertSafeTree(value: unknown, maxDepth: number, depth = 0): void {
  if (!value || typeof value !== 'object') return;
  if (depth > maxDepth) reject('入れ子が深すぎます');
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) reject('不正なキーが含まれています');
    assertSafeTree((value as Record<string, unknown>)[key], maxDepth, depth + 1);
  }
}
function list(value: unknown, name: string, limit = Infinity): unknown[] {
  if (!Array.isArray(value)) return reject(`${name}の形式が不正です`);
  if (value.length > limit) reject(`${name}が上限の ${limit.toLocaleString('ja-JP')}件を超えています`);
  return value as unknown[];
}
function timestamp(value: unknown, nowMs: number, label: string): string {
  return parseStrictIsoTimestamp(value, nowMs) ?? reject(`${label}の日時が不正です`);
}
function readCheck(value: unknown, index: number, nowMs: number): RetentionCheck {
  const label = `定着チェック ${index + 1}件目`;
  if (
    !isObject(value) ||
    typeof value.questionId !== 'string' ||
    !value.questionId ||
    !isGapDays(value.gapDays) ||
    typeof value.correct !== 'boolean'
  )
    return reject(`${label}の形式が不正です`);
  const { questionId, gapDays, correct } = value;
  return { questionId, gapDays, correct, createdAt: timestamp(value.createdAt, nowMs, label) };
}
/** サーバーの id を含む余分な項目を捨て、必要な項目だけを写す */
function readAttempt(value: unknown, index: number, nowMs: number): Attempt {
  const label = `解答 ${index + 1}件目`;
  if (
    !hasAttemptFields(value) ||
    !value.questionId ||
    !(value.choice == null || isIntegerIn(value.choice, 0, 31)) ||
    !(value.selfScore == null || isIntegerIn(value.selfScore, 0, 2)) ||
    !(value.gapDays == null || (value.mode === 'retention' && isGapDays(value.gapDays)))
  )
    return reject(`${label}の形式が不正です`);
  const { questionId, mode, correct, choice, selfScore, lowConfidence, gapDays, elapsedMs } = value;
  return {
    questionId,
    mode,
    correct,
    choice,
    selfScore,
    ...(lowConfidence === undefined ? {} : { lowConfidence }),
    gapDays,
    elapsedMs,
    createdAt: timestamp(value.createdAt, nowMs, label),
  };
}
function readSession(value: unknown, index: number, nowMs: number): Session {
  const label = `セッション ${index + 1}件目`;
  if (!hasSessionFields(value)) return reject(`${label}の形式が不正です`);
  assertSafeTree(value.detail, MAX_DETAIL_DEPTH - 1);
  const detail = JSON.stringify(value.detail);
  if (new TextEncoder().encode(detail).byteLength > MAX_DETAIL_BYTES) reject(`${label}の詳細が大きすぎます`);
  const { kind, mockId, total, correct, scoreRatio, passed } = value;
  return {
    kind,
    mockId,
    startedAt: timestamp(value.startedAt, nowMs, label),
    finishedAt: timestamp(value.finishedAt, nowMs, label),
    total,
    correct,
    scoreRatio,
    passed,
    detail: JSON.parse(detail) as Record<string, unknown>,
  };
}

/**
 * 定着チェックの間隔を持たない解答（/api/progress の応答には含まれない）へ、対応する
 * 定着チェックの記録から間隔を補う。対応がなければ例外を投げず、欠けたまま返す。
 */
export function rehydrateRetentionGapDays(
  attempts: readonly Attempt[],
  checks: readonly RetentionCheck[],
): Attempt[] {
  const key = (item: Pick<Attempt, 'questionId' | 'createdAt' | 'correct'>): string =>
    `${item.questionId}\0${normalizeIso(item.createdAt)}\0${item.correct}`;
  const gaps = new Map<string, number[]>();
  for (const check of checks) {
    const queue = gaps.get(key(check));
    if (queue) queue.push(check.gapDays);
    else gaps.set(key(check), [check.gapDays]);
  }
  // 間隔を持つ解答の分を先に除き、残りを間隔のない解答へ 1 対 1 で割り当てる。
  for (const attempt of attempts) {
    const queue =
      attempt.mode === 'retention' && attempt.gapDays != null ? gaps.get(key(attempt)) : undefined;
    const index = queue?.indexOf(attempt.gapDays!) ?? -1;
    if (index >= 0) queue!.splice(index, 1);
  }
  return attempts.map((attempt) => {
    if (attempt.mode !== 'retention' || attempt.gapDays != null) return attempt;
    const gapDays = gaps.get(key(attempt))?.shift();
    return gapDays === undefined ? attempt : { ...attempt, gapDays };
  });
}

/**
 * 書き出したファイルを検証する。壊れたファイルは 1 件の違反でも全体を拒否し、
 * 問題の公開終了や正答の修正で合わなくなった記録だけを件数付きで除外する。
 */
export function parseBackup(text: string, context: RestoreContext): RestoreData {
  const { exam, mockExams, nowMs = Date.now() } = context;
  let backup: unknown;
  try {
    backup = JSON.parse(text);
  } catch {
    return reject('JSON として読み取れません');
  }
  if (!isObject(backup)) return reject('履歴のファイルではありません');
  assertSafeTree(backup, MAX_DEPTH);
  if (backup.schemaVersion !== undefined && backup.schemaVersion !== 1) reject('この形式の版は扱えません');
  if (backup.exam !== undefined && backup.exam !== exam) reject('別の試験のファイルです');
  const rawAttempts = list(backup.attempts, '解答', RESTORE_LIMITS.attempts);
  const rawSessions = list(backup.sessions, 'セッション', RESTORE_LIMITS.sessions);
  const rawChecks = backup.retentionChecks === undefined ? [] : list(backup.retentionChecks, '定着チェック');
  const checks = rawChecks.map((item, index) => readCheck(item, index, nowMs));
  const bookmarks =
    backup.bookmarks === undefined
      ? undefined
      : list(backup.bookmarks, 'ブックマーク', RESTORE_LIMITS.bookmarks).map((id) =>
          isSafeId(id) ? id : reject('ブックマークの形式が不正です'),
        );
  const questions = new Map(context.questions.map((question) => [question.id, question]));
  const allAttempts = rehydrateRetentionGapDays(
    rawAttempts.map((item, index) => readAttempt(item, index, nowMs)),
    checks,
  );
  if (
    allAttempts.some(
      (item) => item.mode === 'retention' && item.gapDays == null && questions.has(item.questionId),
    )
  )
    reject('定着チェックの間隔が記録されていません');
  const allSessions = rawSessions.map((item, index) => readSession(item, index, nowMs));

  // ここまでで形式の検証は終わり。以降は現在の問題と照合し、合わない記録だけを除く。
  const known = allAttempts.filter((item) => questions.has(item.questionId));
  const attempts = known.filter((item) => matchesQuestion(item, questions.get(item.questionId)!));
  const sessions = allSessions.filter(
    (item) => item.mockId == null || mockExams.some((config) => config.id === item.mockId),
  );
  const uniqueBookmarks = bookmarks && [...new Set(bookmarks)];
  const validBookmarks = uniqueBookmarks?.filter((id) => questions.has(id));
  return {
    attempts,
    sessions,
    bookmarks: validBookmarks,
    skipped: {
      unknownQuestionAttempts: allAttempts.length - known.length,
      answerMismatchAttempts: known.length - attempts.length,
      unknownMockSessions: allSessions.length - sessions.length,
      unknownBookmarks: (uniqueBookmarks?.length ?? 0) - (validBookmarks?.length ?? 0),
    },
    serverOrigin:
      backup.source === 'server' ||
      (rawAttempts.some((item) => isObject(item) && typeof item.id === 'number') &&
        allAttempts.every((item) => item.lowConfidence === undefined)),
  };
}

const attemptKey = (item: Attempt): string =>
  [
    item.questionId,
    item.mode,
    normalizeIso(item.createdAt),
    item.elapsedMs,
    item.choice ?? '',
    item.selfScore ?? '',
    Number(item.correct),
  ].join('\0');
const sessionKey = (item: Session): string =>
  [
    item.kind,
    item.mockId ?? '',
    normalizeIso(item.startedAt),
    normalizeIso(item.finishedAt),
    item.total,
    item.correct,
  ].join('\0');
/** existing にない分だけを返す。同じキーが複数あるときは件数で比べ、本当に別の記録は残す */
function withoutExisting<T>(items: readonly T[], existing: readonly T[], key: (item: T) => string): T[] {
  const counts = new Map<string, number>();
  for (const item of existing) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return items.filter((item) => {
    const count = counts.get(key(item)) ?? 0;
    if (count) counts.set(key(item), count - 1);
    return !count;
  });
}

/** 復習状態と定着チェックを、解答だけから時系列で作り直す。ファイル内の復習状態は信用しない */
function rebuildProgress(attempts: readonly Attempt[], sessions: Session[]): Progress {
  const progress: Progress = { ...emptyProgress(), sessions };
  const chronological = attempts
    .map((attempt) => ({ attempt, at: normalizeIso(attempt.createdAt) }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const { attempt } of chronological)
    // 端末に残る読めない日時の解答は、復習状態には使えないが記録としては残す。
    if (Number.isFinite(Date.parse(attempt.createdAt))) applyAttempts(progress, [attempt]);
    else progress.attempts.push(attempt);
  return progress;
}

/** 復元後の状態を作る。保存はしないため、途中で失敗しても現在の履歴には影響しない */
export function planRestore(
  data: RestoreData,
  mode: RestoreMode,
  current: { progress: Progress; bookmarks: readonly string[] },
): RestorePlan {
  if (mode === 'replace')
    return {
      progress: rebuildProgress(data.attempts, data.sessions),
      bookmarks: data.bookmarks,
      addedAttempts: data.attempts.length,
    };
  const { attempts, sessions, retentionChecks } = current.progress;
  const added = withoutExisting(data.attempts, attempts, attemptKey);
  const nextAttempts = [...rehydrateRetentionGapDays(attempts, retentionChecks), ...added];
  const nextSessions = [...sessions, ...withoutExisting(data.sessions, sessions, sessionKey)];
  const bookmarks = data.bookmarks && [...new Set([...current.bookmarks, ...data.bookmarks])];
  list(nextAttempts, '統合後の解答', RESTORE_LIMITS.attempts);
  list(nextSessions, '統合後のセッション', RESTORE_LIMITS.sessions);
  list(bookmarks ?? [], '統合後のブックマーク', RESTORE_LIMITS.bookmarks);
  return { progress: rebuildProgress(nextAttempts, nextSessions), bookmarks, addedAttempts: added.length };
}

/** 端末の履歴のうち、サーバーにまだない分。/api/import は重複を除かないため、送る前に差分を取る */
export function diffProgressForImport(
  local: Progress,
  server: Progress,
): { attempts: Attempt[]; sessions: Session[]; skippedAttempts: number; skippedSessions: number } {
  const attempts = withoutExisting(
    rehydrateRetentionGapDays(local.attempts, local.retentionChecks),
    server.attempts,
    attemptKey,
  );
  const sessions = withoutExisting(local.sessions, server.sessions, sessionKey);
  return {
    attempts,
    sessions,
    skippedAttempts: local.attempts.length - attempts.length,
    skippedSessions: local.sessions.length - sessions.length,
  };
}
