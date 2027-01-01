import {
  RestoreError,
  type RestoreData,
  type RestoreMode,
  type RestorePlan,
  type RestoreSkippedCounts,
} from '../shared/backup';
import type { Progress } from '../shared/types';

const SERVER_ORIGIN_NOTICE =
  'サーバー保存から書き出した履歴には『自信なし』の記録が含まれないため、復習予定が一部変わることがあります。';

function skippedNotice(skipped: RestoreSkippedCounts): string {
  const parts = [
    ['解答', skipped.unknownQuestionAttempts + skipped.answerMismatchAttempts],
    ['模擬', skipped.unknownMockSessions],
    ['ブックマーク', skipped.unknownBookmarks],
  ].flatMap(([label, count]) => (count ? [`${label} ${count}件`] : []));
  return parts.length ? `公開終了・更新済みの問題に紐づく記録を除外しました（${parts.join('・')}）。` : '';
}
/** 除外の内訳と、サーバー由来のファイルの注意。確認画面と完了後のバナーの両方に出す */
export function restoreNotices(data: RestoreData): string[] {
  return [skippedNotice(data.skipped), data.serverOrigin ? SERVER_ORIGIN_NOTICE : ''].filter(Boolean);
}
export function restoreConfirmation(
  mode: RestoreMode,
  data: RestoreData,
  current: { progress: Progress; bookmarks: readonly string[] },
  plan: RestorePlan,
): string {
  const { progress } = current;
  const bookmarks = plan.bookmarks ?? current.bookmarks;
  const added = mode === 'merge' ? `（新規 +${plan.addedAttempts}件）` : '';
  return [
    mode === 'merge' ? 'ローカル履歴へ統合復元します。' : 'ローカル履歴を上書き復元します。',
    `解答: ${progress.attempts.length}件 → ${plan.progress.attempts.length}件${added} / セッション: ${progress.sessions.length}件 → ${plan.progress.sessions.length}件 / ブックマーク: ${current.bookmarks.length}件 → ${bookmarks.length}件`,
    ...restoreNotices(data),
  ].join('\n');
}

/** すべて書き込むか、すべて元に戻す。途中で容量を超えても、履歴とブックマークを食い違わせない */
export function writeAll(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  entries: readonly (readonly [key: string, value: string])[],
): void {
  const previous = entries.map(([key]) => [key, storage.getItem(key)] as const);
  try {
    for (const [key, value] of entries) storage.setItem(key, value);
  } catch {
    try {
      for (const [key, value] of previous)
        if (value === null) storage.removeItem(key);
        else storage.setItem(key, value);
    } catch {
      throw new RestoreError(
        '保存に失敗し、元の履歴にも戻せませんでした。画面を閉じる前に履歴を JSON で書き出してください。',
      );
    }
    throw new RestoreError('この端末の保存容量の制限により復元できませんでした。履歴は復元前のままです。');
  }
}
