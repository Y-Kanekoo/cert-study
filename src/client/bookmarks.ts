import { isSafeId } from '../shared/validation';

/**
 * 保存値を読む。壊れた値は無視し、例外は投げない。
 * 一時的に非公開になった問題の ID も、復帰したときに戻せるよう残す。
 */
export function parseRawBookmarks(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? [...new Set(value.filter(isSafeId))] : [];
  } catch {
    return [];
  }
}

/** 画面の件数・ボタン・絞り込みに使う、現在公開中の問題だけの集合 */
export function activeBookmarks(
  storedIds: readonly string[],
  validIds: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(storedIds.filter((id) => validIds.has(id)));
}

/** 公開中の問題だけを付け外しする。ほかの保存済み ID と順序は変えない */
export function toggleBookmark(
  storedIds: readonly string[],
  questionId: string,
  validIds: ReadonlySet<string>,
): string[] {
  if (!validIds.has(questionId)) return [...storedIds];
  return storedIds.includes(questionId)
    ? storedIds.filter((id) => id !== questionId)
    : [...storedIds, questionId];
}
