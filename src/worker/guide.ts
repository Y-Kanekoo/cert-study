import { topicQuestionCounts } from '../shared/content';
import {
  guideLabel,
  guideModeOf,
  isAllowedGuideLinkPath,
  isApprovedCommercial,
  isSafeOfficialUrl,
  type ExamResources,
  type ResourceItem,
} from '../shared/resources';
import { escapeHtml } from '../shared/seo';
import type { SyllabusNode } from '../shared/types';
import { renderSsrPage, type SiteContent } from './ssr';

const LINK_LABELS: Record<string, string> = {
  '/': 'アプリを開く',
  '/#practice': '演習を始める',
  '/#mock': '模擬試験を始める',
  '/#review': '復習を始める',
  '/#syllabus': 'シラバスを見る',
};
const paragraphs = (texts: readonly string[]): string =>
  texts.map((text) => `<p>${escapeHtml(text)}</p>`).join('');
const externalLink = (url: string, label: string, rel = ''): string =>
  `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer${rel}">${escapeHtml(label)}</a>`;

function resourceSection(heading: string, items: readonly ResourceItem[]): string {
  if (!items.length) return '';
  const cards = items
    .map((item) => {
      const title = isApprovedCommercial(item)
        ? `${externalLink(item.affiliateUrl, item.title, ' sponsored')} <span class="pr-badge">PR</span>`
        : isSafeOfficialUrl(item.officialUrl)
          ? externalLink(item.officialUrl, item.title)
          : escapeHtml(item.title);
      return `<li class="guide-card"><h3>${title}</h3><p class="muted">${escapeHtml(item.provider)}</p><p>${escapeHtml(item.description)}</p></li>`;
    })
    .join('');
  return `<section class="panel"><h2>${heading}</h2><ul class="guide-cards">${cards}</ul></section>`;
}

/**
 * 試験ガイドの HTML。検証やビルドを経ない値を渡されても安全なよう、
 * リンクの行き先と商用枠の承認をここでもう一度確かめる。
 */
export function renderGuidePage(
  resources: ExamResources,
  content: SiteContent,
  origin: string,
  topics: Map<string, SyllabusNode[]>,
): string {
  const { exam } = content;
  const topicIds = new Set(topicQuestionCounts(content.questions, topics).keys());
  const commercial = resources.resources.filter(isApprovedCommercial);
  const references = resources.resources.filter((item) => item.isCommercial === false);
  const notice = resources.transitionNotice;
  const disclosure = commercial.length
    ? '<p class="pr-disclosure" role="note"><strong>PR・広告</strong>：本ページにはプロモーション（アフィリエイトリンク・有料教材案内）が含まれます。</p>'
    : '';
  const noticeLinks = (notice?.references ?? [])
    .filter(({ url }) => isSafeOfficialUrl(url))
    .map(({ label, url }) => `<li>${externalLink(url, label)}</li>`)
    .join('');
  const transition = notice
    ? `<section class="panel"><h2>${escapeHtml(notice.heading)}</h2><p>${escapeHtml(notice.summary)}</p><ul>${notice.points.map((point) => `<li>${escapeHtml(point)}</li>`).join('')}</ul><p class="muted">確認日: ${escapeHtml(notice.verifiedAt)}</p>${noticeLinks ? `<ul class="ssr-list">${noticeLinks}</ul>` : ''}</section>`
    : '';
  const steps = resources.roadmap
    .map(({ phase, goal, recommendedAction, linkPath }) => {
      const link = isAllowedGuideLinkPath(linkPath, topicIds)
        ? `<a class="btn secondary" href="${escapeHtml(linkPath)}">${LINK_LABELS[linkPath] ?? 'この分野の問題を見る'}</a>`
        : '';
      return `<li class="guide-card"><h3>${escapeHtml(phase)}</h3>${paragraphs([goal, recommendedAction])}${link}</li>`;
    })
    .join('');
  const body = `<article class="panel"><h1>${escapeHtml(resources.title)}</h1>${disclosure}${paragraphs(resources.overview)}<p class="muted">更新日: ${escapeHtml(resources.updatedAt)}</p></article>${transition}<section class="panel"><h2>進め方の目安</h2><ol class="guide-cards">${steps}</ol></section>${resourceSection('参考情報', references)}${resourceSection('参考教材', commercial)}<div class="actions"><a class="btn" href="/">アプリを開く</a></div>`;
  return renderSsrPage(exam, origin, {
    title: `${resources.title} | ${exam.appTitle}`,
    description: resources.seoDescription,
    crumbs: [{ name: guideLabel(guideModeOf(resources)), path: '/guide' }],
    entity: {
      '@type': 'Article',
      headline: resources.title,
      description: resources.seoDescription,
      inLanguage: 'ja',
      dateModified: resources.updatedAt,
      isAccessibleForFree: true,
      about: { '@type': 'Thing', name: exam.name },
      url: `${origin}/guide`,
    },
    body,
  });
}
