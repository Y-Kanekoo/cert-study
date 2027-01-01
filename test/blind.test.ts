import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  blindQuestions,
  compareBlindAnswers,
  parseBlindAnswers,
  parseBlindArgs,
  parseIdList,
  selectQuestions,
} from '../scripts/blind';
import { loadExam } from '../scripts/content';
import type { Question } from '../src/shared/types';

const mcq: Question = {
  id: 'jstqb-blind-1',
  exam: 'jstqb',
  topic: 'FL-1.1.1',
  type: 'mcq',
  difficulty: 1,
  section: 'A',
  question: '適切な説明を選べ。',
  choices: ['甲', '乙', '丙', '丁'],
  answer: 2,
  choiceNotes: ['甲の理由', '乙の理由', '丙の理由', '丁の理由'],
  explanation: '丙が正しい。',
  keywords: ['丙'],
  status: 'verified',
  origin: 'original',
};
const multi: Question = { ...mcq, id: 'jstqb-blind-2', type: 'multi', answer: undefined, answers: [0, 3] };
const self: Question = {
  ...mcq,
  id: 'jstqb-blind-3',
  type: 'self',
  choices: undefined,
  answer: undefined,
  modelAnswer: '模範解答',
  rubric: ['観点'],
};
const questions = [mcq, multi, self];
const complete = { [mcq.id]: 2, [multi.id]: [3, 0] };

describe('ブラインド問題の書き出し', () => {
  it('正答の手掛かりになる項目を除き、解答に必要な項目を残す', () => {
    const blind = blindQuestions(questions);
    for (const item of blind)
      for (const key of [
        'answer',
        'answers',
        'explanation',
        'choiceNotes',
        'modelAnswer',
        'rubric',
        'keywords',
      ])
        expect(item).not.toHaveProperty(key);
    expect(blind[0]).toMatchObject({ id: mcq.id, question: mcq.question, choices: mcq.choices });
    expect(blind[1]).toMatchObject({ type: 'multi', select: 2 });
  });

  it('指定した ID の問題だけを選び、不明な ID は拒否する', () => {
    expect(selectQuestions(questions, [multi.id]).map((question) => question.id)).toEqual([multi.id]);
    expect(() => selectQuestions(questions, [mcq.id, 'jstqb-missing'])).toThrow('jstqb-missing');
  });
});

describe('対象 ID と引数の読み取り', () => {
  it('カンマと改行で区切った一覧を読み、空と重複を拒否する', () => {
    expect(parseIdList('a,b\nc, d\n')).toEqual(['a', 'b', 'c', 'd']);
    for (const empty of ['', ' \n', ',']) expect(() => parseIdList(empty)).toThrow('0 件');
    expect(() => parseIdList('a,b,a')).toThrow('重複しています: a');
  });

  it('試験・解答・ID 指定を読み、誤った指定を拒否する', () => {
    expect(parseBlindArgs(['fe', 'answers.json', '--ids', 'a,b'])).toMatchObject({
      exam: 'fe',
      answersPath: 'answers.json',
      ids: 'a,b',
    });
    expect(parseBlindArgs(['fe', '--ids-file', 'ids.txt']).idsFile).toBe('ids.txt');
    expect(() => parseBlindArgs(['fe', '--ids', 'a', '--ids-file', 'ids.txt'])).toThrow('同時');
    expect(() => parseBlindArgs(['fe', 'answers.json', 'extra'])).toThrow('余分');
    expect(() => parseBlindArgs(['fe', '--id', 'a'])).toThrow();
  });
});

describe('ブラインド解答の照合', () => {
  it('対象の全問が正答のときだけ空配列を返す', () => {
    expect(compareBlindAnswers(questions, complete)).toEqual([]);
    expect(compareBlindAnswers(questions, { [mcq.id]: 2 }, [mcq.id])).toEqual([]);
    expect(compareBlindAnswers(questions, { ...complete, [mcq.id]: 1 })).toEqual([
      `${mcq.id}: 提出 1 / 正解 2`,
    ]);
  });

  it('空の提出と一部だけの提出では、足りない問題をすべて報告する', () => {
    expect(compareBlindAnswers(questions, {})).toEqual([`${mcq.id}: 未提出`, `${multi.id}: 未提出`]);
    expect(compareBlindAnswers(questions, { [mcq.id]: 2 })).toEqual([`${multi.id}: 未提出`]);
    expect(compareBlindAnswers(questions, {}, [multi.id])).toEqual([`${multi.id}: 未提出`]);
  });

  it('対象外の ID、照合できない ID、対象 0 件を拒否する', () => {
    expect(compareBlindAnswers(questions, { ...complete, unknown: 0 })).toEqual([
      'unknown: 対象外の問題 ID です',
    ]);
    expect(compareBlindAnswers(questions, complete, [mcq.id])).toEqual([`${multi.id}: 対象外の問題 ID です`]);
    expect(compareBlindAnswers(questions, { [self.id]: 0 }, [self.id])).toHaveLength(1);
    expect(compareBlindAnswers(questions, { missing: 0 }, ['missing'])).toHaveLength(1);
    expect(compareBlindAnswers(questions, {}, [])).toHaveLength(1);
    expect(compareBlindAnswers([], {})).toHaveLength(1);
  });

  it('JSON.parse が隠す重複 ID と、オブジェクト以外の解答を拒否する', () => {
    expect(parseBlindAnswers(JSON.stringify(complete))).toEqual(complete);
    expect(() => parseBlindAnswers('{"a": 0, "b": [0, 1], "a": 1}')).toThrow('重複しています: a');
    expect(() => parseBlindAnswers('{"a": 0, "\\u0061": 1}')).toThrow('重複しています: a');
    for (const text of ['[]', 'null', '0']) expect(() => parseBlindAnswers(text)).toThrow('解答 JSON');
  });
});

describe('コマンドの終了コード', () => {
  const root = resolve('.');
  let cwd = '';
  let first: Question;
  let second: Question;
  const run = (event: string, ...args: string[]): { status: number | null; output: string } => {
    const result = spawnSync(
      'node',
      [
        '--import',
        join(root, 'node_modules/tsx/dist/loader.mjs'),
        join(root, 'scripts/blind-export.ts'),
        ...args,
      ],
      { cwd, encoding: 'utf8', env: { ...process.env, npm_lifecycle_event: event } },
    );
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const answerFile = (value: string): string => {
    const path = join(cwd, 'answers.json');
    writeFileSync(path, value);
    return path;
  };

  beforeAll(async () => {
    // 書き出し先は cwd 基準のため、リポジトリの .cache を上書きしない一時ディレクトリで動かす。
    cwd = mkdtempSync(join(tmpdir(), 'cert-study-blind-'));
    symlinkSync(join(root, 'content'), join(cwd, 'content'));
    [first, second] = (await loadExam('jstqb')).questions.filter((question) => question.type === 'mcq');
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  it('review:blind は指定した ID だけを書き出し、不明な ID と空の指定で失敗する', () => {
    const ids = `${first.id},${second.id}`;
    expect(run('review:blind', 'jstqb', '--ids', ids)).toMatchObject({ status: 0 });
    const text = readFileSync(join(cwd, '.cache/blind/jstqb.json'), 'utf8');
    expect((JSON.parse(text) as Question[]).map((question) => question.id)).toEqual([first.id, second.id]);
    expect(text).not.toMatch(/"(?:answers?|explanation|choiceNotes|keywords)":/u);
    expect(run('review:blind', 'jstqb', '--ids', 'jstqb-missing').status).toBe(1);
    expect(run('review:blind', 'jstqb', '--ids', '').status).toBe(1);
  });

  it('review:compare は完全な提出だけを成功とし、空・不足・重複・対象外で失敗する', () => {
    const idsFile = join(cwd, 'ids.txt');
    writeFileSync(idsFile, `${first.id}\n${second.id}\n`);
    const compare = (value: string): number | null =>
      run('review:compare', 'jstqb', answerFile(value), '--ids-file', idsFile).status;
    const full = { [first.id]: first.answer, [second.id]: second.answer };
    expect(compare(JSON.stringify(full))).toBe(0);
    expect(compare('{}')).toBe(1);
    expect(compare(JSON.stringify({ [first.id]: first.answer }))).toBe(1);
    expect(compare(JSON.stringify({ ...full, other: 0 }))).toBe(1);
    expect(compare(`${JSON.stringify(full).slice(0, -1)},"${first.id}":${first.answer}}`)).toBe(1);
    expect(run('review:compare', 'jstqb', answerFile('{}')).status).toBe(1);
  });
});
