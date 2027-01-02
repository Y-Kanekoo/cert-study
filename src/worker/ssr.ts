import { formatTopicLabel, inSubtree, topicMap, topicQuestionCounts, walkSyllabus } from '../shared/content';
import { choiceLabel } from '../shared/grading';
import {
  escapeHtml,
  OG_IMAGE,
  ogImageAlt,
  ogImageUrl,
  renderLegalFooter,
  safeJsonLd,
  truncateText,
} from '../shared/seo';
import type { ExamConfig, ExamId, Question, Syllabus, SyllabusNode } from '../shared/types';

// 公開ページの HTML を作る純関数群。通信・D1・リクエスト情報には依存しない。
export type SiteContent = { exam: ExamConfig; syllabus: Syllabus; questions: Question[] };
type TopicIndex = Map<string, SyllabusNode[]>;
type Crumb = { name: string; path: string };

const MAX_RELATED = 5;

/** サイトマップに載せるパス。中身のない 0 問のトピックは自動で除外する */
export function listSitemapPaths(
  syllabus: Syllabus,
  questions: readonly Question[],
  extraPaths: readonly string[] = [],
): string[] {
  const counts = topicQuestionCounts(questions, topicMap(syllabus));
  const paths = ['/', ...extraPaths];
  walkSyllabus(syllabus.tree, (node) => {
    if (counts.has(node.id)) paths.push(`/topics/${node.id}`);
  });
  for (const question of questions) paths.push(`/q/${question.id}`);
  return paths;
}
/** 階層の呼び名。親子で同名のトピックがあっても title を一意にする */
export function topicLevelLabel(exam: ExamId, depth: number): string {
  const labels = exam === 'jstqb' ? ['章', '節', '学習目的'] : ['大分類', '中分類', '小分類'];
  return labels[depth] ?? '分類';
}
/**
 * 同じ末端トピックから順に親へ広げて関連問題を選ぶ。
 * 自問の次から巡回するため、特定の問題だけにリンクが集中しない。
 */
export function relatedQuestions(
  question: Question,
  questions: readonly Question[],
  topics: TopicIndex,
): Question[] {
  const index = questions.findIndex((item) => item.id === question.id);
  const others = [...questions.slice(index + 1), ...questions.slice(0, Math.max(0, index))];
  const related = new Set<Question>();
  for (const node of [...(topics.get(question.topic) ?? [])].reverse())
    for (const item of others) {
      if (related.size >= MAX_RELATED) return [...related];
      if (inSubtree(item, node.id, topics)) related.add(item);
    }
  return [...related];
}

const badges = (labels: string[]): string =>
  `<ul class="meta-badges">${labels.map((label) => `<li>${escapeHtml(label)}</li>`).join('')}</ul>`;

function questionBadges(question: Question): string[] {
  return [
    // JSTQB には科目の区分がない（データ上は全問 A）。
    ...(question.exam === 'jstqb' ? [] : [`科目${question.section}`]),
    `難易度 ${question.difficulty}`,
    ...(question.k ? [`K${question.k}`] : []),
  ];
}
function questionList(questions: readonly Question[]): string {
  return `<ul class="ssr-list">${questions
    .map(
      (question) =>
        `<li><a href="/q/${escapeHtml(question.id)}">${escapeHtml(truncateText(question.question, 90))}</a>${badges(questionBadges(question))}</li>`,
    )
    .join('')}</ul>`;
}
const topicCrumbs = (nodes: readonly SyllabusNode[]): Crumb[] =>
  nodes.map((node) => ({ name: node.title, path: `/topics/${node.id}` }));

const learningResource = (
  exam: ExamConfig,
  resource: Record<string, unknown>,
  url: string,
): Record<string, unknown> => ({
  '@type': 'LearningResource',
  ...resource,
  inLanguage: 'ja',
  isAccessibleForFree: true,
  educationalLevel: exam.name,
  url,
});
/** 公開ページの共通シェル。entity は JSON-LD でパンくずの次に載せる、ページの主題 */
export function renderSsrPage(
  exam: ExamConfig,
  origin: string,
  page: {
    title: string;
    description: string;
    crumbs: Crumb[];
    entity: Record<string, unknown>;
    body: string;
    noindex?: boolean;
    ogType?: 'article' | 'website';
    ogImage?: { path: string; alt: string };
    /** 同じ Origin から配信する ES モジュールのパス */
    scripts?: readonly string[];
  },
): string {
  const crumbs = [{ name: 'ホーム', path: '/' }, ...page.crumbs];
  const url = `${origin}${crumbs.at(-1)!.path}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const image = escapeHtml(page.ogImage ? `${origin}${page.ogImage.path}` : ogImageUrl(origin));
  const imageAlt = escapeHtml(page.ogImage?.alt ?? ogImageAlt(exam));
  const scripts = (page.scripts ?? [])
    .map((path) => `\n    <script type="module" src="${escapeHtml(path)}"></script>`)
    .join('');
  const jsonLd = safeJsonLd({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: crumbs.map((crumb, index) => ({
          '@type': 'ListItem',
          position: index + 1,
          name: crumb.name,
          item: `${origin}${crumb.path}`,
        })),
      },
      page.entity,
    ],
  });
  const breadcrumb = crumbs
    .map((crumb, index) =>
      index === crumbs.length - 1
        ? `<li aria-current="page">${escapeHtml(crumb.name)}</li>`
        : `<li><a href="${escapeHtml(crumb.path)}">${escapeHtml(crumb.name)}</a></li>`,
    )
    .join('');
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="theme-color" content="${escapeHtml(exam.themeColor)}" />
    <meta name="description" content="${description}" />${page.noindex ? '\n    <meta name="robots" content="noindex, follow" />' : ''}
    <link rel="canonical" href="${escapeHtml(url)}" />
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="stylesheet" href="/app.css" />
    <meta property="og:type" content="${page.ogType ?? 'article'}" />
    <meta property="og:locale" content="ja_JP" />
    <meta property="og:site_name" content="${escapeHtml(exam.appTitle)}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:url" content="${escapeHtml(url)}" />
    <meta property="og:image" content="${image}" />
    <meta property="og:image:type" content="${OG_IMAGE.type}" />
    <meta property="og:image:width" content="${OG_IMAGE.width}" />
    <meta property="og:image:height" content="${OG_IMAGE.height}" />
    <meta property="og:image:alt" content="${imageAlt}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${image}" />
    <meta name="twitter:image:alt" content="${imageAlt}" />
    <title>${title}</title>
    <script type="application/ld+json">${jsonLd}</script>${scripts}
  </head>
  <body>
    <div class="shell ssr">
      <header class="ssr-header"><span>${escapeHtml(exam.appTitle)}</span><span class="muted">${escapeHtml(exam.name)}</span></header>
      <nav class="breadcrumb" aria-label="パンくずリスト"><ol>${breadcrumb}</ol></nav>
      <main>${page.body}</main>
      ${renderLegalFooter(exam)}
    </div>
  </body>
</html>
`;
}

function renderAnswer(question: Question): string {
  const choices = question.choices ?? [];
  const correct = question.type === 'multi' ? (question.answers ?? []) : [question.answer ?? -1];
  const answer =
    question.type === 'self'
      ? `<h2>模範解答</h2><p>${escapeHtml(question.modelAnswer)}</p><h2>採点観点</h2><ul>${(question.rubric ?? []).map((point) => `<li>${escapeHtml(point)}</li>`).join('')}</ul>`
      : `<p class="ssr-correct">正解: ${correct.map((index) => `${choiceLabel(index)}. ${escapeHtml(choices[index])}`).join('、')}</p>`;
  const notes =
    question.type !== 'self' && question.choiceNotes?.length
      ? `<h2>選択肢ごとの解説</h2><ul>${question.choiceNotes.map((note, index) => `<li>${choiceLabel(index)}. ${escapeHtml(note)}</li>`).join('')}</ul>`
      : '';
  return `<details class="ssr-answer"><summary>正解と解説を見る</summary>${answer}<h2>解説</h2><p>${escapeHtml(question.explanation)}</p>${notes}</details>`;
}
function renderChoices(question: Question): string {
  if (question.type === 'self')
    return '<p class="muted">記述式の問題です。自分の言葉で答えを書き出してから、模範解答と採点観点を確かめてください。</p>';
  const note = question.type === 'multi' ? `<p>（${question.answers?.length ?? 0} つ選択）</p>` : '';
  return `${note}<ol class="ssr-choices">${(question.choices ?? []).map((choice, index) => `<li>${choiceLabel(index)}. ${escapeHtml(choice)}</li>`).join('')}</ol>`;
}
export function renderQuestionPage(
  question: Question,
  content: SiteContent,
  origin: string,
  topics: TopicIndex,
): string {
  const { exam } = content;
  const pathNodes = topics.get(question.topic) ?? [];
  const leafTitle = pathNodes.at(-1)?.title ?? question.topic;
  const related = relatedQuestions(question, content.questions, topics);
  const keywords = question.keywords ?? [];
  const tags = keywords.length
    ? `<ul class="tags" aria-label="キーワード">${keywords.map((keyword) => `<li>${escapeHtml(keyword)}</li>`).join('')}</ul>`
    : '';
  const body = `<article class="panel">${badges([exam.shortName, ...questionBadges(question), question.id])}<h1>${escapeHtml(leafTitle)}（${escapeHtml(question.id)}）</h1><p class="question">${escapeHtml(question.question)}</p>${question.code ? `<pre class="code">${escapeHtml(question.code)}</pre>` : ''}${renderChoices(question)}${renderAnswer(question)}${tags}</article><div class="actions"><a class="btn" href="/#practice?question=${encodeURIComponent(question.id)}">この問題をアプリで解く（履歴・SM-2復習に記録）</a><a class="btn secondary" href="/#practice?topic=${encodeURIComponent(question.topic)}">同じ分野をアプリで練習する</a><a class="btn secondary" href="/topics/${escapeHtml(question.topic)}">このトピックの問題一覧</a></div>${related.length ? `<section class="panel"><h2>関連問題</h2>${questionList(related)}</section>` : ''}`;
  return renderSsrPage(exam, origin, {
    title: `${truncateText(question.question, 42)} | ${leafTitle} | ${exam.appTitle}`,
    description: `【${exam.shortName}・${leafTitle}】${truncateText(question.question, 96)} 正解と詳しい解説つきオリジナル問題。`,
    crumbs: [...topicCrumbs(pathNodes), { name: question.id, path: `/q/${question.id}` }],
    entity: learningResource(
      exam,
      {
        name: `${exam.shortName} 問題 ${question.id}（${leafTitle}）`,
        description: truncateText(question.question, 140),
        learningResourceType: 'Practice problem',
        about: { '@type': 'Thing', name: formatTopicLabel(question.topic, topics) },
        ...(keywords.length ? { keywords } : {}),
      },
      `${origin}/q/${question.id}`,
    ),
    body,
  });
}
export function renderTopicPage(
  pathNodes: readonly SyllabusNode[],
  content: SiteContent,
  origin: string,
  topics: TopicIndex,
): string {
  const { exam } = content;
  const node = pathNodes.at(-1)!;
  const level = topicLevelLabel(exam.exam, pathNodes.length - 1);
  const topicPath = formatTopicLabel(node.id, topics);
  const questions = content.questions.filter((question) => inSubtree(question, node.id, topics));
  const counts = topicQuestionCounts(questions, topics);
  const description = `${exam.name}（${exam.shortName}）「${topicPath}（${level}）」のオリジナル演習問題 ${questions.length}問。${node.k ? `知識レベル K${node.k}。` : ''}無料・登録不要で練習・SM-2復習が可能。`;
  const children = (node.children ?? [])
    .map((child) => {
      const count = counts.get(child.id) ?? 0;
      const title = escapeHtml(child.title);
      // 0 問のトピックは索引対象から外しているため、リンクも張らない。
      const label = count ? `<a href="/topics/${escapeHtml(child.id)}">${title}</a>` : title;
      return `<li>${label}<span class="stats">${count}問</span></li>`;
    })
    .join('');
  const body = `<section class="panel"><h1>${escapeHtml(node.title)}</h1>${badges([level, `${questions.length}問`, ...(node.k ? [`K${node.k}`] : [])])}${questions.length ? `<div class="actions"><a class="btn" href="/#practice?topic=${encodeURIComponent(node.id)}">この分野をアプリで練習する</a></div>` : '<p>この分野の問題は準備中です。</p>'}</section>${children ? `<section class="panel"><h2>下位の分野</h2><ul class="ssr-list">${children}</ul></section>` : ''}${questions.length ? `<section class="panel"><h2>収録問題</h2>${questionList(questions)}</section>` : ''}`;
  return renderSsrPage(exam, origin, {
    title: `${node.title}（${level}）の問題一覧（${questions.length}問） | ${exam.appTitle}`,
    description,
    crumbs: topicCrumbs(pathNodes),
    entity: learningResource(
      exam,
      {
        name: `${node.title}（${level}）の問題一覧`,
        description,
        learningResourceType: 'Study guide',
        about: { '@type': 'Thing', name: topicPath },
        mainEntity: {
          '@type': 'ItemList',
          numberOfItems: questions.length,
          itemListElement: questions.map((question, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            url: `${origin}/q/${question.id}`,
            name: truncateText(question.question, 60),
          })),
        },
      },
      `${origin}/topics/${node.id}`,
    ),
    body,
    noindex: !questions.length,
  });
}
