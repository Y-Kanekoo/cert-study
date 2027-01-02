import { build, type Plugin } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { topicMap, topicQuestionCounts } from '../src/shared/content';
import { hasPlanner, summarizePlannerBank, type PlannerBankSummary } from '../src/shared/planner';
import {
  guideModeOf,
  sanitizeResourcesForBundle,
  type ExamResources,
  type GuideMode,
} from '../src/shared/resources';
import {
  buildHomeJsonLd,
  escapeHtml,
  OG_IMAGE,
  ogImageAlt,
  ogImageUrl,
  renderHomeBootFallback,
  safeJsonLd,
  siteOrigin,
} from '../src/shared/seo';
import type { ExamConfig, Question, Syllabus } from '../src/shared/types';
import { renderOgCard, renderPlanOgCard } from './og-card';

// ファイルへ書き出さない純粋なビルド処理。dist/ への出力は scripts/build.ts が担う。
export type BuildAssets = { appJs: string; appCss: string; html: string; sources: string };
export type ExamContent = {
  config: ExamConfig;
  syllabus: Syllabus;
  questions: Question[];
  resources?: ExamResources;
};

const MAX_WORKER_BYTES = 1_000_000;
/** 確定ハッシュと同じ 16 文字にして、1 パス目と 2 パス目のバイト長をそろえる */
const PLACEHOLDER_HASH = '0'.repeat(16);

async function bundleClient(): Promise<string> {
  const result = await build({
    entryPoints: ['src/client/app.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
  return result.outputFiles[0].text;
}
/** /plan だけで読み込むスクリプト。問題数と比率は、問題データから数えた値を埋め込む */
export async function bundlePlan(bank: PlannerBankSummary): Promise<string> {
  const result = await build({
    entryPoints: ['src/client/plan.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    minify: true,
    define: { __PLANNER_DATA__: JSON.stringify(bank) },
  });
  return result.outputFiles[0].text;
}
export async function loadAssets(): Promise<BuildAssets> {
  const [appJs, appCss, html, sources] = await Promise.all([
    bundleClient(),
    readFile('src/client/app.css', 'utf8'),
    readFile('src/client/index.html', 'utf8'),
    readFile('docs/SOURCES.md', 'utf8'),
  ]);
  return { appJs, appCss, html, sources };
}
export function renderIndexHtml(
  template: string,
  config: ExamConfig,
  syllabus: Syllabus,
  questionCount: number,
  {
    guideMode = 'none',
    linkedTopicIds,
  }: { guideMode?: GuideMode; linkedTopicIds?: ReadonlySet<string> } = {},
): string {
  const origin = siteOrigin(config);
  const values: Record<string, string> = {
    THEME: escapeHtml(config.themeColor),
    TITLE: escapeHtml(config.appTitle),
    OG_TITLE: escapeHtml(config.ogTitle ?? config.appTitle),
    DESCRIPTION: escapeHtml(config.seoDescription ?? config.appTitle),
    CANONICAL: escapeHtml(`${origin}/`),
    OG_IMAGE: escapeHtml(ogImageUrl(origin)),
    OG_IMAGE_TYPE: OG_IMAGE.type,
    OG_IMAGE_WIDTH: String(OG_IMAGE.width),
    OG_IMAGE_HEIGHT: String(OG_IMAGE.height),
    OG_IMAGE_ALT: escapeHtml(ogImageAlt(config)),
    JSON_LD: safeJsonLd(buildHomeJsonLd(config, origin)),
    GUIDE_LINK: guideMode,
    INITIAL_HTML: renderHomeBootFallback(config, syllabus, questionCount, true, linkedTopicIds),
  };
  // 1 回の走査と関数置換により、値に含まれる「$&」や別の目印が再展開されるのを防ぐ。
  return template.replace(/__([A-Z_]+)__/g, (placeholder: string, key: string) => {
    if (!(key in values)) throw new Error(`index.html に未定義の目印があります: ${placeholder}`);
    return values[key];
  });
}
export function renderManifest(config: ExamConfig): string {
  return JSON.stringify({
    id: '/',
    name: config.appTitle,
    short_name: config.shortName,
    description: config.seoDescription ?? config.appTitle,
    lang: 'ja',
    start_url: '/',
    display: 'standalone',
    theme_color: config.themeColor,
    background_color: '#ffffff',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
  });
}
/**
 * Worker を 2 回バンドルする。1 回目の出力全体から求めたハッシュを 2 回目で埋め込むため、
 * 画面・問題・Worker のどれを変えても全 ETag が変わり、同じ入力なら同じ出力になる。
 */
export async function buildWorker(
  { config, syllabus, questions, resources }: ExamContent,
  assets: BuildAssets,
  plugins: Plugin[] = [],
): Promise<{ code: Uint8Array; buildHash: string }> {
  const verified = questions.filter((q) => q.status === 'verified');
  const topicIds = new Set(topicQuestionCounts(verified, topicMap(syllabus)).keys());
  const bundledResources = resources && sanitizeResourcesForBundle(resources, topicIds);
  // 合格プランナーは応用情報だけに同梱する。
  const plan = hasPlanner(config.exam)
    ? {
        js: JSON.stringify(await bundlePlan(summarizePlannerBank(config, syllabus, verified))),
        card: JSON.stringify(Buffer.from(renderPlanOgCard(config)).toString('base64')),
      }
    : { js: 'undefined', card: 'undefined' };
  const define = {
    __EXAM__: JSON.stringify(config.exam),
    __HTML__: JSON.stringify(
      renderIndexHtml(assets.html, config, syllabus, verified.length, {
        guideMode: guideModeOf(bundledResources),
        linkedTopicIds: topicIds,
      }),
    ),
    __APP_JS__: JSON.stringify(assets.appJs),
    __APP_CSS__: JSON.stringify(assets.appCss.replace('#1e6fd9', config.themeColor)),
    __MANIFEST__: JSON.stringify(renderManifest(config)),
    __SOURCES__: JSON.stringify(assets.sources),
    __CONTENT__: JSON.stringify({ exam: config, syllabus, questions: verified }),
    __OG_CARD_BASE64__: JSON.stringify(Buffer.from(renderOgCard(config)).toString('base64')),
    __PLAN_JS__: plan.js,
    __PLAN_OG_CARD_BASE64__: plan.card,
    __RESOURCES__: bundledResources ? JSON.stringify(bundledResources) : 'undefined',
  };
  const bundle = async (buildHash: string): Promise<Uint8Array> => {
    const result = await build({
      entryPoints: ['src/worker/index.ts'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      // 既定の ascii は日本語 1 文字を \uXXXX の 6 バイトにするため、UTF-8 のまま埋め込む。
      charset: 'utf8',
      minify: true,
      define: { ...define, __BUILD_HASH__: JSON.stringify(buildHash) },
      plugins,
    });
    return result.outputFiles[0].contents;
  };
  const buildHash = createHash('sha256')
    .update(await bundle(PLACEHOLDER_HASH))
    .digest('hex')
    .slice(0, PLACEHOLDER_HASH.length);
  const code = await bundle(buildHash);
  if (code.byteLength >= MAX_WORKER_BYTES) throw new Error(`${config.exam}: Worker が 1 MB を超えました`);
  return { code, buildHash };
}
