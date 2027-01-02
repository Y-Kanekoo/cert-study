import { SCHEDULE_TEXT } from '../shared/ap-schedule';
import {
  planOutputView,
  planScheduleRows,
  scheduleStatusView,
  scheduleTableView,
  type ViewNode,
} from '../shared/plan-view';
import {
  buildPlan,
  buildShareText,
  EXAM_LABELS,
  LEVEL_LABELS,
  MINUTE_OPTIONS,
  parsePlannerQuery,
  PLAN_PATH,
  selectableRange,
  serializePlannerQuery,
  shareIntentUrl,
  type PlannerBankSummary,
} from '../shared/planner';
import { escapeHtml, PLAN_OG_IMAGE } from '../shared/seo';
import { renderSsrPage, type SiteContent } from './ssr';

const TITLE = '最後の応用情報 合格プランナー';
const DESCRIPTION =
  '2026年度後期で終了する応用情報技術者試験（AP）の残り日数と苦手分野から、試験日までの学習計画・やらないこと・今日の10問を無料・登録不要で作成。';

export function toHtml(node: ViewNode): string {
  if (typeof node === 'string') return escapeHtml(node);
  const attributes = Object.entries(node.attributes)
    .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
    .join('');
  return `<${node.tag}${attributes}>${node.children.map(toHtml).join('')}</${node.tag}>`;
}
const chips = (
  legend: string,
  type: 'radio' | 'checkbox',
  name: string,
  options: readonly (readonly [string | number, string])[],
  checked: string | number | null,
): string =>
  `<fieldset class="chips"><legend>${escapeHtml(legend)}</legend>${options
    .map(
      ([value, label]) =>
        `<label class="chip"><input type="${type}" name="${name}" value="${value}"${value === checked ? ' checked' : ''}>${escapeHtml(label)}</label>`,
    )
    .join('')}</fieldset>`;

/**
 * プランナーのページ。URL のクエリは使わず、現在時刻だけから既定の計画を描く。
 * 入力欄は /plan.js が起動するまで無効にし、JavaScript がなくても既定の計画と日程を読めるようにする。
 */
export function renderPlanPage(
  content: SiteContent,
  bank: PlannerBankSummary,
  origin: string,
  now: Date,
): string {
  const { exam } = content;
  const input = parsePlannerQuery('', now);
  const plan = buildPlan(input, now, bank);
  const { jstDate } = plan.schedule;
  const dateField = (
    id: string,
    name: string,
    label: string,
    subject: 'A' | 'B',
    value: string,
    hidden: boolean,
  ) => {
    const range = selectableRange(subject, jstDate);
    return `<label class="plan-date"${hidden ? ' hidden' : ''}><span>${label}</span><input type="date" id="${id}" name="${name}" min="${range.min}" max="${range.max}" value="${value}"></label>`;
  };
  const onlyB = input.exam === 'b';
  const form = `<form id="plan-form" class="panel" autocomplete="off"><h2>条件を決める</h2><noscript><p class="plan-notice">JavaScript を有効にすると、条件を変えて計画を作り直せます。このページには既定の条件の計画を載せています。</p></noscript><fieldset id="plan-fields" aria-label="計画の条件" disabled>${chips('受ける科目', 'radio', 'exam', EXAM_LABELS, input.exam)}${dateField('plan-date', 'date', onlyB ? '科目B の目標日' : '科目A の目標日', onlyB ? 'B' : 'A', input.date, false)}${dateField('plan-bdate', 'bdate', '科目B の目標日', 'B', input.bdate, input.exam !== 'both')}${chips(
    '1日の勉強時間',
    'radio',
    'min',
    MINUTE_OPTIONS.map((minutes) => [minutes, `${minutes}分`] as const),
    input.min,
  )}${chips('いまの到達度', 'radio', 'lvl', LEVEL_LABELS, input.lvl)}${chips(
    '苦手な分野（複数選択）',
    'checkbox',
    'weak',
    bank.categories.map(({ code, title }) => [code, title] as const),
    null,
  )}<p class="muted" id="weak-note" hidden>全9分野を選ぶと、分野をしぼらない計画と同じになります。</p></fieldset></form>`;
  const shareUrl = `${origin}${PLAN_PATH}?${serializePlannerQuery(input)}`;
  const share = `<section class="panel" id="share"><h2>この計画を共有する</h2><label class="plan-share"><span>共有用の URL</span><input id="share-url" type="text" readonly value="${escapeHtml(shareUrl)}"></label><div class="actions"><button type="button" class="btn secondary" id="copy-share" disabled>共有URLをコピー</button><a class="btn secondary" id="share-x" href="${escapeHtml(shareIntentUrl(buildShareText(plan, shareUrl)))}" target="_blank" rel="noopener noreferrer">Xで共有</a></div><p id="share-status" aria-live="polite"></p></section>`;
  const schedule = `<section class="panel" id="schedule"><h2>IPA 公表日程</h2>${toHtml(scheduleTableView(planScheduleRows()))}<p class="muted">CBT 方式の試験時間は科目A・科目B とも150分です。最新の日程と申込条件は IPA のページでご確認ください。</p><p><a href="${SCHEDULE_TEXT.sourceUrl}" target="_blank" rel="noopener noreferrer">${SCHEDULE_TEXT.sourceLabel}</a></p></section>`;
  const body = `<div class="plan-page"><article class="panel"><h1>${TITLE}</h1><p>現行の応用情報技術者試験は2026年度で終了します。最後の回に向けて、残り日数と苦手分野から「やらないこと」と今日の10問を決めます。</p><div id="plan-status">${toHtml(scheduleStatusView(plan.schedule))}</div></article><p class="sr-only" id="plan-live" aria-live="polite"></p><div class="plan-layout">${form}<div id="plan-output">${planOutputView(plan, bank).map(toHtml).join('')}</div></div>${share}${schedule}<p class="muted">計画の数値は本アプリの収録問題と模擬試験の出題比率から計算した目安で、本試験の出題や合否を保証しません。IPA とは無関係の独立したプロジェクトで、問題はすべてオリジナルです。</p></div>`;
  return renderSsrPage(exam, origin, {
    title: `${TITLE} | ${exam.appTitle}`,
    description: DESCRIPTION,
    crumbs: [{ name: '合格プランナー', path: PLAN_PATH }],
    entity: {
      '@type': 'WebApplication',
      name: TITLE,
      url: `${origin}${PLAN_PATH}`,
      description: DESCRIPTION,
      applicationCategory: 'EducationalApplication',
      operatingSystem: 'Any',
      inLanguage: 'ja',
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'JPY' },
      about: { '@type': 'Thing', name: exam.name },
    },
    body,
    ogType: 'website',
    ogImage: PLAN_OG_IMAGE,
    scripts: ['/plan.js'],
  });
}
