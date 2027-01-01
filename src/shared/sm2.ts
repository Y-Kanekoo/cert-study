import type { Attempt, SrsState } from './types';

/** 復習間隔の上限（約 100 年）。連続正解で間隔が伸び続け、次回日時が Date の範囲を超えるのを防ぐ */
export const MAX_INTERVAL_DAYS = 36500;

export function qualityForAttempt(attempt: Attempt): number {
  if (!attempt.correct) return 1;
  if (attempt.lowConfidence || attempt.selfScore === 1) return 3;
  return attempt.elapsedMs <= 15000 ? 5 : 4;
}

export function updateSrs(
  previous: SrsState | undefined,
  questionId: string,
  quality: number,
  at: string,
): SrsState {
  const q = Math.max(0, Math.min(5, quality));
  const ease = Math.max(1.3, (previous?.ease ?? 2.5) + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
  const repetitions = q < 3 ? 0 : (previous?.repetitions ?? 0) + 1;
  const rawInterval =
    q < 3
      ? 1
      : repetitions === 1
        ? 1
        : repetitions === 2
          ? 6
          : Math.max(1, Math.round((previous?.intervalDays ?? 6) * ease));
  const intervalDays = Number.isFinite(rawInterval)
    ? Math.min(MAX_INTERVAL_DAYS, rawInterval)
    : MAX_INTERVAL_DAYS;
  const dueAt = new Date(new Date(at).getTime() + intervalDays * 86400000).toISOString();
  return {
    questionId,
    ease,
    repetitions,
    intervalDays,
    dueAt,
    lapses: (previous?.lapses ?? 0) + (q < 3 ? 1 : 0),
    lastResult: q >= 3,
    lastSeenAt: at,
    firstCorrectAt: previous?.firstCorrectAt ?? (q >= 3 ? at : null),
  };
}
export function dueQueue(states: SrsState[], now: string): SrsState[] {
  const time = Date.parse(now);
  return states
    .filter((s) => Date.parse(s.dueAt) <= time)
    .sort((a, b) => {
      const score = (s: SrsState) => s.lapses * 10 + Math.max(0, (time - Date.parse(s.dueAt)) / 86400000);
      return score(b) - score(a) || a.questionId.localeCompare(b.questionId);
    });
}
