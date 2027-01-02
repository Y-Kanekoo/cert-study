import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { topicMap } from '../src/shared/content';
import type { Question } from '../src/shared/types';
import { renderQuestionPage, renderTopicPage, type SiteContent } from '../src/worker/ssr';

const base: Question = {
  id: 'fe-x-1',
  exam: 'fe',
  topic: 'leaf',
  type: 'mcq',
  difficulty: 1,
  section: 'A',
  question: '問い <1> & "2"',
  code: 'if (a < b) {}',
  choices: ['一', '二', '三', '四'],
  answer: 1,
  choiceNotes: ['い', 'ろ', 'は', 'に'],
  explanation: '説明',
  keywords: ['語'],
  status: 'verified',
  origin: 'original',
};
const content: SiteContent = {
  exam: {
    exam: 'fe',
    name: '試験',
    shortName: 'FE',
    appTitle: 'アプリ',
    themeColor: '#123456',
    publicUrl: 'https://x.example',
    mockExams: [],
    notes: [],
    disclaimer: '免責',
    copyrightNotice: '権利',
    siblings: [{ exam: 'ap', name: '別', url: 'https://y.example/' }],
  },
  syllabus: {
    exam: 'fe',
    title: '分類',
    source: { name: '原典', version: '1', url: 'https://z.example', publisher: '団体' },
    tree: [
      {
        id: 'root',
        title: '大',
        children: [
          { id: 'leaf', title: '小', k: 2 },
          { id: 'empty', title: '空' },
        ],
      },
    ],
  },
  questions: [
    base,
    { ...base, id: 'fe-x-2', type: 'multi', answer: undefined, answers: [0, 2], keywords: undefined },
    { ...base, id: 'fe-x-3', type: 'self', choices: undefined, modelAnswer: '例', rubric: ['点'] },
  ],
};

it('問題ページと分野ページの HTML を、共通シェルの一般化より前から 1 バイトも変えない', () => {
  const topics = topicMap(content.syllabus);
  const pages = [
    ...content.questions.map((question) =>
      renderQuestionPage(question, content, 'https://x.example', topics),
    ),
    ...[...topics.values()].map((nodes) => renderTopicPage(nodes, content, 'https://x.example', topics)),
  ];
  // main（3117771）の出力に OGP カードのタグを加えた値。雛形を意図して変えるときだけ、差分を確かめて更新する。
  expect(createHash('sha256').update(pages.join('\0')).digest('hex')).toBe(
    'cb1e3ee2e156d150b7f4505a9bd038263a9c2b2325291238158bb62b0411db4b',
  );
});
