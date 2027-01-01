import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exams, loadExam } from './content';
import type { ExamId } from '../src/shared/types';
import {
  blindQuestions,
  compareBlindAnswers,
  parseBlindAnswers,
  parseBlindArgs,
  parseIdList,
  selectQuestions,
} from './blind';

async function main(): Promise<void> {
  const args = parseBlindArgs(process.argv.slice(2));
  const exam = args.exam as ExamId;
  if (!exams.includes(exam)) throw new Error('試験は fe、ap、jstqb のいずれかを指定してください');
  const { questions } = await loadExam(exam);
  const idText = args.idsFile === undefined ? args.ids : await readFile(args.idsFile, 'utf8');
  const ids = idText === undefined ? undefined : parseIdList(idText);
  const targets = ids ? selectQuestions(questions, ids) : questions;
  if (process.env.npm_lifecycle_event === 'review:blind') {
    if (args.answersPath) throw new Error(`余分な引数があります: ${args.answersPath}`);
    await mkdir(join('.cache', 'blind'), { recursive: true });
    const blind = blindQuestions(targets);
    const path = join('.cache', 'blind', `${exam}.json`);
    await writeFile(path, JSON.stringify(blind, null, 2));
    console.log(`${path}: ${blind.length}問を書き出しました`);
    return;
  }
  if (!args.answersPath) throw new Error('解答 JSON のパスを指定してください');
  const answers = parseBlindAnswers(await readFile(args.answersPath, 'utf8'));
  const mismatches = compareBlindAnswers(questions, answers, ids);
  for (const message of mismatches) console.log(message);
  const expected = ids?.length ?? questions.filter((question) => question.type !== 'self').length;
  console.log(
    `対象${expected}問 / 提出${Object.keys(answers).length}問 / 不備・不一致${mismatches.length}件`,
  );
  if (mismatches.length) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
