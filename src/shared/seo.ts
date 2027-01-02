import { topicMap, topicQuestionCounts } from './content';
import type { ExamConfig, ExamId, Question, Syllabus, SyllabusNode } from './types';

export const NAV_LABELS = [
  'ホーム',
  'シラバス',
  '練習',
  '復習',
  '定着チェック',
  '模擬試験',
  '分析',
  '設定',
] as const;
/** ナビ外のリンク名に含めてはいけない語（E2E の部分一致ロケーターとの衝突を防ぐ） */
export const FORBIDDEN_LINK_SUBSTRINGS = [...NAV_LABELS, '学習', '模擬', '進捗'] as const;
/** 試験実施団体との関係を誤認させうる語 */
export const FORBIDDEN_LEGAL_WORDS = ['公認', '認定', '準拠', '対応', '公式'] as const;

/** OGP カードの唯一の定義。画像は scripts/og-card.ts がビルド時に作り、Worker に埋め込んで path で配信する */
export const OG_IMAGE = { path: '/og-card.png', width: 1200, height: 630, type: 'image/png' } as const;
/** 合格プランナー（応用情報だけ）のカード。大きさと形式は OG_IMAGE と同じ */
export const PLAN_OG_IMAGE = {
  path: '/plan-og-card.png',
  alt: '最後の応用情報 合格プランナーの紹介画像',
} as const;

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );
}
export function escapeXml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char] ?? char,
  );
}
/** script 要素からの脱出と JS の行区切り文字を無害化した JSON-LD を返す */
export function safeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}
/** 空白を畳み、サロゲートペアを壊さないようコードポイント単位で切り詰める */
export function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}
/** リクエストのホストは信用せず、検証済みの publicUrl だけから正規 Origin を返す */
export function siteOrigin(exam: Pick<ExamConfig, 'exam' | 'publicUrl'>): string {
  let parsed: URL;
  try {
    parsed = new URL(exam.publicUrl);
  } catch {
    throw new Error(`${exam.exam}: publicUrl の形式が不正です`);
  }
  // origin との完全一致で、パス・クエリ・認証情報・末尾スラッシュをまとめて拒否する。
  if (parsed.protocol !== 'https:' || exam.publicUrl !== parsed.origin)
    throw new Error(`${exam.exam}: publicUrl は末尾スラッシュなしの https://origin である必要があります`);
  return parsed.origin;
}
export function defaultDisclaimer(exam: ExamConfig): string {
  return (
    exam.disclaimer ??
    `本アプリは${exam.name}の公開シラバス構成を参考に独自作成したオリジナル学習教材であり、試験実施団体とは無関係の独立したプロジェクトです。`
  );
}
export const ogImageUrl = (origin: string): string => `${origin}${OG_IMAGE.path}`;
export const ogImageAlt = (exam: ExamConfig): string => `${exam.ogTitle ?? exam.appTitle}の紹介画像`;
/** RFC 9110 の弱比較。CDN の圧縮で W/ が付いた ETag も一致とみなす */
export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const stripWeak = (tag: string): string => tag.trim().replace(/^W\//, '');
  const target = stripWeak(etag);
  return header.split(',').some((part) => part.trim() === '*' || stripWeak(part) === target);
}
export function validateExamConfigs(configs: Partial<Record<ExamId, ExamConfig>>): string[] {
  const errors: string[] = [];
  const origins = new Map<string, ExamId>();
  for (const [examId, config] of Object.entries(configs) as [ExamId, ExamConfig][]) {
    try {
      const origin = siteOrigin(config);
      const previous = origins.get(origin);
      if (previous) errors.push(`${examId}: publicUrl が ${previous} と重複しています (${origin})`);
      else origins.set(origin, examId);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : `${examId}: publicUrl が不正です`);
    }
    const seen = new Set<ExamId>();
    for (const sibling of config.siblings ?? []) {
      const label = `${examId}: siblings[${sibling.exam}]`;
      if (sibling.exam === examId) errors.push(`${examId}: siblings に自試験が含まれています`);
      if (seen.has(sibling.exam)) errors.push(`${examId}: siblings に ${sibling.exam} が重複しています`);
      seen.add(sibling.exam);
      const target = configs[sibling.exam];
      if (!target) errors.push(`${examId}: siblings の対象試験 ${sibling.exam} が存在しません`);
      else if (sibling.url !== `${target.publicUrl}/`)
        errors.push(`${label}.url が ${target.publicUrl}/ と一致しません`);
      if (!sibling.name.trim()) errors.push(`${label}.name が空です`);
      for (const word of FORBIDDEN_LINK_SUBSTRINGS)
        if (sibling.name.includes(word))
          errors.push(`${label}.name にナビと衝突する語「${word}」が含まれます`);
    }
    for (const field of ['ogTitle', 'seoDescription', 'disclaimer', 'copyrightNotice'] as const) {
      const value = config[field];
      if (value === undefined) continue;
      if (!value.trim()) errors.push(`${examId}: ${field} が空です`);
      for (const word of FORBIDDEN_LEGAL_WORDS)
        if (value.includes(word)) errors.push(`${examId}: ${field} に禁止語「${word}」が含まれます`);
    }
  }
  return errors;
}

export function renderRobotsTxt(origin: string): string {
  // 最長一致の規則により、画面描画に必要な /api/content だけを許可する。
  return `User-agent: *
Allow: /
Allow: /api/content
Disallow: /api/

Sitemap: ${origin}/sitemap.xml
`;
}
export function renderSitemapXml(origin: string, paths: readonly string[]): string {
  const urls = paths.map((path) => `  <url><loc>${escapeXml(`${origin}${path}`)}</loc></url>\n`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}</urlset>
`;
}
export function renderLlmsTxt(
  exam: ExamConfig,
  syllabus: Syllabus,
  questions: readonly Question[],
  origin: string,
  { guideLabel = '', plannerPath = '' }: { guideLabel?: string; plannerPath?: string } = {},
): string {
  const counts = topicQuestionCounts(questions, topicMap(syllabus));
  const topicLines = (nodes: SyllabusNode[], depth = 0): string =>
    nodes
      .map((node) => {
        const count = counts.get(node.id);
        if (!count) return '';
        const line = `${'  '.repeat(depth)}- [${node.title}](${origin}/topics/${node.id}): ${count}問\n`;
        return line + topicLines(node.children ?? [], depth + 1);
      })
      .join('');
  const questionLines = questions
    .map(
      (question) =>
        `- [${question.id}](${origin}/q/${question.id}): ${truncateText(question.question, 60)}\n`,
    )
    .join('');
  const siblings = (exam.siblings ?? []).map((sibling) => `- [${sibling.name}](${sibling.url})\n`).join('');
  return `# ${exam.appTitle}

> ${exam.seoDescription ?? exam.name}

検証済みのオリジナル問題 ${questions.length}問を収録しています。${defaultDisclaimer(exam)}
${exam.copyrightNotice ? `\n${exam.copyrightNotice}\n` : ''}
## ページ

- [トップ](${origin}/): 演習アプリ本体
${guideLabel ? `- [${guideLabel}](${origin}/guide): 試験概要・学習計画・参考情報\n` : ''}${plannerPath ? `- [合格プランナー](${origin}${plannerPath}): 2026年度後期（最終回）の残り日数・苦手分野別計画と今日の10問\n` : ''}- [出典一覧](${origin}/sources.md): 参考にした公開文書と版

${siblings ? `## 姉妹アプリ\n\n${siblings}\n` : ''}## 収録分野

${topicLines(syllabus.tree)}
## 問題一覧

${questionLines}`;
}
export function renderIconSvg(exam: ExamConfig): string {
  const label = exam.shortName.split(' ').at(-1) ?? exam.shortName;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${escapeXml(exam.themeColor)}"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="28" font-weight="700" fill="#fff">${escapeXml(label)}</text></svg>`;
}
export function buildHomeJsonLd(exam: ExamConfig, origin: string): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: exam.appTitle,
    alternateName: exam.ogTitle,
    url: `${origin}/`,
    description: exam.seoDescription,
    applicationCategory: 'EducationalApplication',
    operatingSystem: 'Any',
    inLanguage: 'ja',
    isAccessibleForFree: true,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'JPY' },
    about: { '@type': 'Thing', name: exam.name },
  };
}
/**
 * SPA 起動前にクローラへ見せる初期 HTML。
 * linkedTopicIds を渡すと、索引対象から外した 0 問の分野にはリンクを張らない。
 * E2E は h1 の表示で起動完了を判定するため、h1・nav・.card・.source・role="status" を含めない。
 */
export function renderHomeBootFallback(
  exam: ExamConfig,
  syllabus: Syllabus,
  questionCount: number,
  linkTopics = false,
  linkedTopicIds?: ReadonlySet<string>,
): string {
  const topics = syllabus.tree
    .map((node) => {
      const title = escapeHtml(node.title);
      const linked = linkTopics && (!linkedTopicIds || linkedTopicIds.has(node.id));
      return `<li>${linked ? `<a href="/topics/${escapeHtml(node.id)}">${title}</a>` : title}</li>`;
    })
    .join('');
  return `<div class="shell boot-fallback"><p class="boot-title">${escapeHtml(exam.appTitle)}</p><p>${escapeHtml(exam.seoDescription ?? exam.name)}（検証済みオリジナル問題 ${questionCount}問）</p><ul>${topics}</ul><p class="muted">${escapeHtml(defaultDisclaimer(exam))}</p></div>`;
}
/** 免責・著作権・姉妹アプリの共通フッター（SPA と 404 ページで共用） */
export function renderLegalFooter(exam: ExamConfig): string {
  const copyright = exam.copyrightNotice
    ? `<p class="copyright">${escapeHtml(exam.copyrightNotice)}</p>`
    : '';
  const siblings = exam.siblings?.length
    ? `<div class="siblings"><span>姉妹アプリ:</span><ul>${exam.siblings
        .map(
          (sibling) =>
            `<li><a href="${escapeHtml(sibling.url)}" rel="noopener">${escapeHtml(sibling.name)}</a></li>`,
        )
        .join('')}</ul></div>`
    : '';
  return `<footer class="site-footer"><p class="disclaimer">${escapeHtml(defaultDisclaimer(exam))}</p>${copyright}${siblings}</footer>`;
}
export function renderNotFoundHtml(exam: ExamConfig): string {
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="robots" content="noindex" />
    <meta name="theme-color" content="${escapeHtml(exam.themeColor)}" />
    <link rel="icon" href="/icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/app.css" />
    <title>ページが見つかりません | ${escapeHtml(exam.appTitle)}</title>
  </head>
  <body>
    <div class="shell not-found">
      <main>
        <h1>ページが見つかりません</h1>
        <p>URL が間違っているか、ページが移動または削除されています。</p>
        <p><a class="btn" href="/">トップへ戻る</a></p>
      </main>
      ${renderLegalFooter(exam)}
    </div>
  </body>
</html>
`;
}
