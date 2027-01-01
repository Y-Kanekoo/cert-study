import { parseArgs } from 'node:util';
import type { Question } from '../src/shared/types';

export type BlindAnswer = number | number[];
export type BlindArgs = { exam?: string; answersPath?: string; ids?: string; idsFile?: string };

/** 未知のオプションや余分な引数は例外にし、指定の誤りを全件対象として処理しない。 */
export function parseBlindArgs(args: string[]): BlindArgs {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ids: { type: 'string' }, 'ids-file': { type: 'string' } },
  });
  if (positionals.length > 2) throw new Error(`余分な引数があります: ${positionals.slice(2).join(' ')}`);
  if (values.ids !== undefined && values['ids-file'] !== undefined)
    throw new Error('--ids と --ids-file は同時に指定できません');
  const [exam, answersPath] = positionals;
  return { exam, answersPath, ids: values.ids, idsFile: values['ids-file'] };
}

/** カンマ・空白・改行で区切った ID 一覧を読む。空の一覧と重複は指定の誤りとして扱う。 */
export function parseIdList(text: string): string[] {
  const ids = text.split(/[\s,]+/u).filter(Boolean);
  if (!ids.length) throw new Error('対象の問題 ID が 0 件です');
  const repeated = duplicates(ids);
  if (repeated.length) throw new Error(`対象の問題 ID が重複しています: ${repeated.join(', ')}`);
  return ids;
}

export function selectQuestions(questions: Question[], ids: string[]): Question[] {
  const known = new Set(questions.map((question) => question.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`対象の問題 ID が見つかりません: ${unknown.join(', ')}`);
  const targets = new Set(ids);
  return questions.filter((question) => targets.has(question.id));
}

export function blindQuestions(questions: Question[]): Record<string, unknown>[] {
  return questions.map(
    ({ answer, answers, explanation, choiceNotes, modelAnswer, rubric, keywords, ...rest }) => {
      void answer;
      void answers;
      void explanation;
      void choiceNotes;
      void modelAnswer;
      void rubric;
      void keywords;
      return rest.type === 'multi' ? { ...rest, select: answers?.length ?? 0 } : rest;
    },
  );
}

/** JSON.parse は同じキーの後勝ちで重複を隠すため、元の文字列から最上位のキーを調べる。 */
export function parseBlindAnswers(text: string): Record<string, BlindAnswer> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('解答 JSON は { "問題ID": 解答 } の形にしてください');
  const keys: string[] = [];
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:]/gu) ?? [];
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1 && token !== ':' && tokens[index + 1] === ':')
      keys.push(JSON.parse(token) as string);
  }
  const repeated = duplicates(keys);
  if (repeated.length) throw new Error(`同じ問題 ID の解答が重複しています: ${repeated.join(', ')}`);
  return parsed as Record<string, BlindAnswer>;
}

/** 対象の全問に正しい解答があるときだけ空配列を返す。expectedIds を省くと選択式の全問を対象にする。 */
export function compareBlindAnswers(
  questions: Question[],
  answers: Record<string, BlindAnswer>,
  expectedIds?: string[],
): string[] {
  const byId = new Map(questions.filter((q) => q.type !== 'self').map((q) => [q.id, q]));
  const expectedSet = new Set(expectedIds ?? byId.keys());
  if (!expectedSet.size) return ['照合対象の問題が 0 件です'];
  const mismatches: string[] = [];
  for (const id of expectedSet) {
    const question = byId.get(id);
    if (!question) {
      mismatches.push(`${id}: 照合できる選択式の問題がありません`);
      continue;
    }
    if (!Object.hasOwn(answers, id)) {
      mismatches.push(`${id}: 未提出`);
      continue;
    }
    const submitted = answers[id];
    const expected = question.type === 'multi' ? question.answers : question.answer;
    const correct =
      question.type === 'multi'
        ? Array.isArray(submitted) &&
          submitted.length === question.answers?.length &&
          new Set(submitted).size === submitted.length &&
          submitted.every((index) => question.answers?.includes(index))
        : typeof submitted === 'number' && submitted === expected;
    if (!correct)
      mismatches.push(`${id}: 提出 ${JSON.stringify(submitted)} / 正解 ${JSON.stringify(expected)}`);
  }
  for (const id of Object.keys(answers))
    if (!expectedSet.has(id)) mismatches.push(`${id}: 対象外の問題 ID です`);
  return mismatches;
}

function duplicates(values: string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}
