import { dueQueue } from '../shared/sm2';
import { isSafeId } from '../shared/validation';
export { choiceLabel } from '../shared/grading';
import type { Progress, Question, SrsState } from '../shared/types';

export function availableReviewQueue(
  states: SrsState[],
  at: string,
  questions: readonly Pick<Question, 'id'>[],
): SrsState[] {
  const ids = new Set(questions.map((question) => question.id));
  return dueQueue(states, at).filter((state) => ids.has(state.questionId));
}

export function homeStats(
  progress: Progress,
  at: Date,
  questions?: readonly Pick<Question, 'id'>[],
): {
  due: number;
  retentionRate: number | null;
  answered: number;
  accuracy: number | null;
  streak: number;
} {
  const checks = progress.retentionChecks;
  const attempts = progress.attempts;
  const localDay = (date: Date): string => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const days = new Set(attempts.map((attempt) => localDay(new Date(attempt.createdAt))));
  const day = new Date(at);
  if (!days.has(localDay(day))) day.setDate(day.getDate() - 1);
  let streak = 0;
  while (days.has(localDay(day))) {
    streak++;
    day.setDate(day.getDate() - 1);
  }
  const time = at.toISOString();
  const due = questions ? availableReviewQueue(progress.srs, time, questions) : dueQueue(progress.srs, time);
  return {
    due: due.length,
    retentionRate: checks.length ? checks.filter((check) => check.correct).length / checks.length : null,
    answered: attempts.length,
    accuracy: attempts.length ? attempts.filter((attempt) => attempt.correct).length / attempts.length : null,
    streak,
  };
}

export function remainingMs(startedAt: string, minutes: number, at: number): number {
  return Math.max(0, minutes * 60000 - (at - Date.parse(startedAt)));
}

export type DeepLink = { question: Question | null; hadParam: boolean };

/**
 * `#practice?question=`（公開ページの導線）→ `?q=`（外部リンク）→ `?utm_content=`（X の投稿）の順に調べる。
 * 先の候補が空や不正でも、後の候補に有効な ID があればそれを使う。
 */
export function resolveDeepLink(hash: string, search: string, questions: readonly Question[]): DeepLink {
  const hashQuery = hash.startsWith('#practice?') ? hash.slice('#practice?'.length) : '';
  const params = new URLSearchParams(search);
  const candidates = [
    new URLSearchParams(hashQuery).get('question'),
    params.get('q'),
    params.get('utm_content'),
  ].filter((value) => value !== null);
  for (const candidate of candidates) {
    const id = candidate.trim();
    const question = isSafeId(id) ? questions.find((item) => item.id === id) : undefined;
    if (question) return { question, hadParam: true };
  }
  return { question: null, hadParam: candidates.length > 0 };
}

export const CONTINUE_LIMIT = 5;

/** 同じ分野の続きに出せる問題。今回解いた問題は除く */
export function continuationPool(
  topic: string,
  answered: readonly Pick<Question, 'id'>[],
  questions: readonly Question[],
): Question[] {
  const seen = new Set(answered.map((question) => question.id));
  return questions.filter((question) => question.topic === topic && !seen.has(question.id));
}
