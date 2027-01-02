import { inSubtree, topicMap } from '../shared/content';
import {
  parsePlanHash,
  planDeckSpec,
  type DeckRequest,
  type DeckSlot,
  type PlannerBankSummary,
} from '../shared/planner';
import { dueQueue } from '../shared/sm2';
import { shuffle } from '../shared/study';
import { isSafeId } from '../shared/validation';
export { choiceLabel } from '../shared/grading';
import type { Attempt, Progress, Question, SrsState } from '../shared/types';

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

type TopicIndex = ReturnType<typeof topicMap>;
const fitsSlot = (question: Question, slot: DeckSlot, topics: TopicIndex): boolean =>
  question.section === slot.section &&
  (question.type === 'self') === (slot.kind === 'self') &&
  inSubtree(question, slot.topicId, topics);

/**
 * 計画の配分どおりに問題を選ぶ。枠の数は /plan の表示と同じ planDeckSpec で決め、
 * 枠の中では「直近で間違えた → まだ解いていない → 解いた」の順に使う。
 * avoid（直前に解いた 10 問）は、ほかに出せる問題がないときだけ使う。
 */
export function drawPlanDeck(
  request: DeckRequest,
  questions: readonly Question[],
  topics: TopicIndex,
  attempts: readonly Attempt[],
  bank: PlannerBankSummary,
  random: () => number,
  avoid: ReadonlySet<string> = new Set(),
): Question[] {
  const latest = new Map<string, Attempt>();
  for (const attempt of attempts) {
    const previous = latest.get(attempt.questionId);
    if (!previous || previous.createdAt <= attempt.createdAt) latest.set(attempt.questionId, attempt);
  }
  const rank = ({ id }: Question): number => {
    const last = latest.get(id);
    return (avoid.has(id) ? 3 : 0) + (!last ? 1 : last.correct ? 2 : 0);
  };
  // 並べ替えは安定なので、同じ優先度の中では混ぜた順序が残る。
  const pool = shuffle([...questions], random).sort((x, y) => rank(x) - rank(y));
  const used = new Set<string>();
  const picked = planDeckSpec(request, bank).slots.flatMap((slot) => {
    const chosen = pool
      .filter((question) => !used.has(question.id) && fitsSlot(question, slot, topics))
      .slice(0, slot.count);
    for (const { id } of chosen) used.add(id);
    return chosen;
  });
  // 科目A → 科目B の選択式 → 記述の順に出す。分野の順番は混ぜる。
  const stage = ({ section, type }: Question): number => (section === 'A' ? 0 : type === 'self' ? 2 : 1);
  return shuffle(picked, random).sort((x, y) => stage(x) - stage(y));
}

/** `#practice?section=…&src=plan` を 10 問に直す。対象外のリンクと、出せる問題がないときは null */
export function resolvePlanDeck(
  hash: string,
  questions: readonly Question[],
  topics: TopicIndex,
  attempts: readonly Attempt[],
  bank: PlannerBankSummary,
  random: () => number,
): { request: DeckRequest; questions: Question[] } | null {
  const request = parsePlanHash(hash, topics);
  if (!request) return null;
  const deck = drawPlanDeck(request, questions, topics, attempts, bank, random);
  return deck.length ? { request, questions: deck } : null;
}
