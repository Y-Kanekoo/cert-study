import { qualityForAttempt, updateSrs } from '../shared/sm2';
import { evaluateApSchedule, scheduleVersion } from '../shared/ap-schedule';
import { topicMap } from '../shared/content';
import { hasPlanner, PLAN_PATH, summarizePlannerBank } from '../shared/planner';
import { guideLabel, guideModeOf, type ExamResources } from '../shared/resources';
import {
  matchesIfNoneMatch,
  OG_IMAGE,
  PLAN_OG_IMAGE,
  renderIconSvg,
  renderLlmsTxt,
  renderNotFoundHtml,
  renderRobotsTxt,
  renderSitemapXml,
  siteOrigin,
} from '../shared/seo';
import type {
  Attempt,
  ExamConfig,
  ExamId,
  Progress,
  Question,
  Session,
  SrsState,
  Syllabus,
} from '../shared/types';
import { IMPORT_LIMITS, isObject, validateAttempt, validateSession } from '../shared/validation';
import { renderGuidePage } from './guide';
import { renderPlanPage } from './plan';
import { listSitemapPaths, renderQuestionPage, renderTopicPage } from './ssr';

declare const __EXAM__: ExamId;
declare const __HTML__: string;
declare const __APP_JS__: string;
declare const __APP_CSS__: string;
declare const __MANIFEST__: string;
declare const __SOURCES__: string;
declare const __CONTENT__: { exam: ExamConfig; syllabus: Syllabus; questions: Question[] };
declare const __BUILD_HASH__: string | undefined;
declare const __RESOURCES__: ExamResources | undefined;
declare const __OG_CARD_BASE64__: string | undefined;
declare const __PLAN_JS__: string | undefined;
declare const __PLAN_OG_CARD_BASE64__: string | undefined;

type Env = { DB: D1Database; TOKEN_SHA256: string; EXAM?: string };
const D1_MAX_BOUND_PARAMS = 100;
const content = __CONTENT__;
const contentJson = JSON.stringify(content);
const questions = new Map(content.questions.map((q) => [q.id, q]));
const topics = topicMap(content.syllabus);
// 単体テストなどビルドを経ない実行では未定義になる。その場合 /guide は公開しない。
const resources = typeof __RESOURCES__ === 'object' && __RESOURCES__ !== null ? __RESOURCES__ : null;
// 起動時に一度だけ復号し、要求ごとの変換をなくす。未定義か空なら公開せず、0 バイトの画像を返さない。
const decodeImage = (base64: string | undefined): Uint8Array<ArrayBuffer> | null =>
  base64 ? Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)) : null;
const ogCard = decodeImage(typeof __OG_CARD_BASE64__ === 'string' ? __OG_CARD_BASE64__ : undefined);
// 合格プランナーは応用情報だけ。/plan.js を同梱しない試験ではこの式がビルド時に null へ置き換わり、
// 描画処理ごと Worker に入らない（/plan 系のパスはすべて 404 になる）。
const planner =
  typeof __PLAN_JS__ === 'string' && hasPlanner(content.exam.exam)
    ? {
        bank: summarizePlannerBank(content.exam, content.syllabus, content.questions),
        js: __PLAN_JS__,
        ogCard: decodeImage(
          typeof __PLAN_OG_CARD_BASE64__ === 'string' ? __PLAN_OG_CARD_BASE64__ : undefined,
        ),
        render: renderPlanPage,
      }
    : null;
const sitemapPaths = listSitemapPaths(content.syllabus, content.questions, [
  ...(resources ? ['/guide'] : []),
  ...(planner ? [PLAN_PATH] : []),
]);
const CONTENT_ROUTE = /^\/(q|topics)\/([A-Za-z0-9._-]+)(\/?)$/;
// 単体テストなどビルドを経ない実行では未定義になる。
const BUILD_HASH = typeof __BUILD_HASH__ === 'string' && __BUILD_HASH__ ? __BUILD_HASH__ : 'dev';
const canonicalOrigin = siteOrigin(content.exam);
const canonicalHost = new URL(canonicalOrigin).hostname;
// 版なし URL は毎回再検証させ、問題・画面・採点の版ずれを防ぐ。
const REVALIDATE_CACHE = 'public, no-cache';
const STATIC_META_CACHE = 'public, max-age=3600';
const VARY_AUTH = { Vary: 'Authorization' };
const NOINDEX = { 'X-Robots-Tag': 'noindex' };
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};
function baseHeaders(url: URL): Record<string, string> {
  return url.protocol === 'https:' && url.hostname === canonicalHost
    ? { ...securityHeaders, 'Strict-Transport-Security': 'max-age=31536000' }
    : { ...securityHeaders };
}
/** 存在を確認済みの公開リソースを返す。304 と HEAD では本文を生成しない */
export function publicCached(
  request: Request,
  url: URL,
  body: string | Uint8Array<ArrayBuffer> | (() => string),
  type: string,
  etagKey: string,
  cacheControl = REVALIDATE_CACHE,
  extra: Record<string, string> = {},
): Response {
  const etag = `"${BUILD_HASH}-${etagKey}"`;
  const headers = {
    ...baseHeaders(url),
    'Content-Type': type,
    'Cache-Control': cacheControl,
    ETag: etag,
    ...extra,
  };
  if (matchesIfNoneMatch(request.headers.get('If-None-Match'), etag))
    return new Response(null, { status: 304, headers });
  if (request.method === 'HEAD') return new Response(null, { headers });
  return new Response(typeof body === 'function' ? body() : body, { headers });
}
function noStore(
  url: URL,
  body: string | null,
  status = 200,
  type = 'application/json; charset=utf-8',
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...baseHeaders(url), 'Content-Type': type, 'Cache-Control': 'no-store', ...extra },
  });
}
function json(url: URL, value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return noStore(url, JSON.stringify(value), status, undefined, extra);
}
function fail(url: URL, message: string, status = 400, extra: Record<string, string> = {}): Response {
  return json(url, { error: message }, status, extra);
}
async function parseBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}
async function authorized(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (!env.TOKEN_SHA256?.trim()) return fail(url, '認証が設定されていません', 503, VARY_AUTH);
  if (!/^[0-9a-f]{64}$/i.test(env.TOKEN_SHA256)) return fail(url, '認証が設定されていません', 503, VARY_AUTH);
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '');
  if (!match) return fail(url, '認証が必要です', 401, VARY_AUTH);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1]));
  const actual = [...new Uint8Array(bytes)];
  const expected = env.TOKEN_SHA256.match(/../g)?.map((part) => parseInt(part, 16)) ?? [];
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= actual[i] ^ expected[i];
  return diff === 0 ? null : fail(url, 'トークンが正しくありません', 401, VARY_AUTH);
}
const isAttempt = (value: unknown): value is Attempt => validateAttempt(value, questions);
const isSession = (value: unknown): value is Session => validateSession(value, content.exam.mockExams);
function rowSrs(row: Record<string, unknown>): SrsState {
  return {
    questionId: String(row.question_id),
    ease: Number(row.ease),
    intervalDays: Number(row.interval_days),
    repetitions: Number(row.repetitions),
    dueAt: String(row.due_at),
    lapses: Number(row.lapses),
    lastResult: !!row.last_result,
    lastSeenAt: String(row.last_seen_at),
    firstCorrectAt: row.first_correct_at === null ? null : String(row.first_correct_at),
  };
}
function sessionStatement(db: D1Database, session: Session): D1PreparedStatement {
  return db
    .prepare(
      'INSERT INTO sessions(exam,kind,mock_id,started_at,finished_at,total,correct,score_ratio,passed,detail_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .bind(
      __EXAM__,
      session.kind,
      session.mockId ?? null,
      session.startedAt,
      session.finishedAt,
      session.total,
      session.correct,
      session.scoreRatio,
      session.passed == null ? null : Number(session.passed),
      JSON.stringify(session.detail),
    );
}
async function writeBatches(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  // D1 の変数上限は各文に適用される。バッチ内の文数に固定上限はないため、送信量を 1000 文単位に分ける。
  for (let index = 0; index < statements.length; index += 1000) {
    await db.batch(statements.slice(index, index + 1000));
  }
}
function insertRows(
  db: D1Database,
  table: string,
  columns: string[],
  rows: (string | number | null)[][],
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  const chunkSize = Math.floor(D1_MAX_BOUND_PARAMS / columns.length);
  for (let index = 0; index < rows.length; index += chunkSize) {
    const chunk = rows.slice(index, index + chunkSize);
    const values = chunk.map(() => `(${columns.map(() => '?').join(',')})`).join(',');
    statements.push(
      db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES${values}`).bind(...chunk.flat()),
    );
  }
  return statements;
}
async function recordAttempts(
  db: D1Database,
  attempts: Attempt[],
  sessions: Session[] = [],
): Promise<SrsState[]> {
  const rows = await db
    .prepare('SELECT * FROM srs_state WHERE exam=?')
    .bind(__EXAM__)
    .all<Record<string, unknown>>();
  const states = new Map(
    rows.results.map((row) => {
      const state = rowSrs(row);
      return [state.questionId, state] as const;
    }),
  );
  const results: SrsState[] = new Array(attempts.length);
  const statements: D1PreparedStatement[] = [];
  const attemptRows: (string | number | null)[][] = [];
  const retentionRows: (string | number | null)[][] = [];
  const chronological = attempts
    .map((attempt, index) => ({ attempt, index }))
    .sort((a, b) => a.attempt.createdAt.localeCompare(b.attempt.createdAt) || a.index - b.index);
  for (const { attempt, index } of chronological) {
    attemptRows.push([
      __EXAM__,
      attempt.questionId,
      attempt.mode,
      Number(attempt.correct),
      attempt.choice ?? null,
      attempt.selfScore ?? null,
      attempt.elapsedMs,
      attempt.createdAt,
    ]);
    const quality = qualityForAttempt(attempt);
    const state = updateSrs(states.get(attempt.questionId), attempt.questionId, quality, attempt.createdAt);
    states.set(attempt.questionId, state);
    results[index] = state;
    if (attempt.mode === 'retention')
      retentionRows.push([
        __EXAM__,
        attempt.questionId,
        attempt.gapDays ?? null,
        Number(attempt.correct),
        attempt.createdAt,
      ]);
  }
  statements.push(
    ...insertRows(
      db,
      'attempts',
      ['exam', 'question_id', 'mode', 'correct', 'choice', 'self_score', 'elapsed_ms', 'created_at'],
      attemptRows,
    ),
  );
  statements.push(
    ...insertRows(
      db,
      'retention_checks',
      ['exam', 'question_id', 'gap_days', 'correct', 'created_at'],
      retentionRows,
    ),
  );
  for (const questionId of new Set(attempts.map((attempt) => attempt.questionId))) {
    const state = states.get(questionId)!;
    statements.push(
      db
        .prepare(
          'INSERT INTO srs_state(exam,question_id,ease,interval_days,repetitions,due_at,lapses,last_result,last_seen_at,first_correct_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(exam,question_id) DO UPDATE SET ease=excluded.ease,interval_days=excluded.interval_days,repetitions=excluded.repetitions,due_at=excluded.due_at,lapses=excluded.lapses,last_result=excluded.last_result,last_seen_at=excluded.last_seen_at,first_correct_at=excluded.first_correct_at',
        )
        .bind(
          __EXAM__,
          state.questionId,
          state.ease,
          state.intervalDays,
          state.repetitions,
          state.dueAt,
          state.lapses,
          Number(state.lastResult),
          state.lastSeenAt,
          state.firstCorrectAt,
        ),
    );
  }
  statements.push(...sessions.map((session) => sessionStatement(db, session)));
  await writeBatches(db, statements);
  return results;
}
async function progress(db: D1Database): Promise<Progress> {
  const [a, s, ss, r] = await Promise.all([
    db
      .prepare('SELECT * FROM attempts WHERE exam=? ORDER BY created_at,id')
      .bind(__EXAM__)
      .all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM srs_state WHERE exam=?').bind(__EXAM__).all<Record<string, unknown>>(),
    db
      .prepare('SELECT * FROM sessions WHERE exam=? ORDER BY finished_at,id')
      .bind(__EXAM__)
      .all<Record<string, unknown>>(),
    db
      .prepare('SELECT * FROM retention_checks WHERE exam=? ORDER BY created_at,id')
      .bind(__EXAM__)
      .all<Record<string, unknown>>(),
  ]);
  return {
    attempts: a.results.map((row) => ({
      id: Number(row.id),
      questionId: String(row.question_id),
      mode: row.mode as Attempt['mode'],
      correct: !!row.correct,
      choice: row.choice === null ? null : Number(row.choice),
      selfScore: row.self_score === null ? null : Number(row.self_score),
      elapsedMs: Number(row.elapsed_ms),
      createdAt: String(row.created_at),
    })),
    srs: s.results.map(rowSrs),
    sessions: ss.results.map((row) => ({
      id: Number(row.id),
      kind: row.kind as Session['kind'],
      mockId: row.mock_id === null ? null : String(row.mock_id),
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
      total: Number(row.total),
      correct: Number(row.correct),
      scoreRatio: Number(row.score_ratio),
      passed: row.passed === null ? null : !!row.passed,
      detail: JSON.parse(String(row.detail_json)) as Record<string, unknown>,
    })),
    retentionChecks: r.results.map((row) => ({
      questionId: String(row.question_id),
      gapDays: Number(row.gap_days),
      correct: !!row.correct,
      createdAt: String(row.created_at),
    })),
  };
}
/**
 * 試験ガイド・合格プランナー・問題・トピックの SSR ページを返す。D1 は使わず、埋め込み済みの内容だけで描画する。
 * 未知の ID に If-None-Match: * が付いても 304 にしないよう、存在の確認を先に行う。
 */
function handleContentPage(request: Request, url: URL, now: Date): Response | null {
  const moved = (path: string): Response =>
    new Response(null, {
      status: 308,
      headers: { ...baseHeaders(url), Location: path, 'Cache-Control': STATIC_META_CACHE },
    });
  const page = (render: () => string, etagKey: string): Response =>
    publicCached(request, url, render, 'text/html; charset=utf-8', etagKey);
  if (resources && url.pathname === '/guide/') return moved('/guide');
  if (resources && url.pathname === '/guide')
    return page(
      () => renderGuidePage(resources, content, canonicalOrigin, topics, now),
      // 日程を載せる試験だけ、日付と申込状態が変わるたびに別の版として扱う。
      resources.examSchedule ? `guide-${scheduleVersion(evaluateApSchedule(now))}` : 'guide',
    );
  if (planner && url.pathname === `${PLAN_PATH}/`) return moved(PLAN_PATH);
  if (planner && url.pathname === PLAN_PATH)
    return page(
      () => planner.render(content, planner.bank, canonicalOrigin, now),
      `plan-${scheduleVersion(evaluateApSchedule(now))}`,
    );
  const match = CONTENT_ROUTE.exec(url.pathname);
  if (!match) return null;
  const [, kind, id, slash] = match;
  const question = kind === 'q' ? questions.get(id) : undefined;
  const pathNodes = kind === 'topics' ? topics.get(id) : undefined;
  if (!question && !pathNodes) return null;
  if (slash) return moved(`/${kind}/${id}`);
  return question
    ? page(() => renderQuestionPage(question, content, canonicalOrigin, topics), `q-${id}`)
    : page(() => renderTopicPage(pathNodes!, content, canonicalOrigin, topics), `t-${id}`);
}
/** API 以外の GET / HEAD を処理する。一覧にないパスはすべて 404 にする */
function handlePage(request: Request, url: URL, now: Date): Response {
  const asset = (
    body: string | (() => string),
    type: string,
    etagKey: string,
    cacheControl?: string,
    extra?: Record<string, string>,
  ): Response => publicCached(request, url, body, `${type}; charset=utf-8`, etagKey, cacheControl, extra);
  // asset() は charset を付けるため、画像には使わない。
  if (ogCard && url.pathname === OG_IMAGE.path)
    return publicCached(request, url, ogCard, OG_IMAGE.type, 'og-card', STATIC_META_CACHE);
  if (planner?.ogCard && url.pathname === PLAN_OG_IMAGE.path)
    return publicCached(request, url, planner.ogCard, OG_IMAGE.type, 'plan-og-card', STATIC_META_CACHE);
  if (planner && url.pathname === '/plan.js') return asset(planner.js, 'text/javascript', 'plan-js');
  switch (url.pathname) {
    case '/':
      return asset(__HTML__, 'text/html', 'html');
    case '/index.html':
      return new Response(null, {
        status: 301,
        headers: { ...baseHeaders(url), Location: '/', 'Cache-Control': STATIC_META_CACHE },
      });
    case '/app.js':
      return asset(__APP_JS__, 'text/javascript', 'app-js');
    case '/app.css':
      return asset(__APP_CSS__, 'text/css', 'app-css');
    case '/manifest.webmanifest':
      return asset(__MANIFEST__, 'application/manifest+json', 'manifest');
    case '/sources.md':
      return asset(__SOURCES__, 'text/markdown', 'sources', REVALIDATE_CACHE, NOINDEX);
    case '/icon.svg':
      return asset(() => renderIconSvg(content.exam), 'image/svg+xml', 'icon', STATIC_META_CACHE);
    case '/favicon.ico':
      return new Response(null, {
        status: 204,
        headers: { ...baseHeaders(url), 'Cache-Control': 'public, max-age=86400' },
      });
    case '/robots.txt':
      return asset(() => renderRobotsTxt(canonicalOrigin), 'text/plain', 'robots', STATIC_META_CACHE);
    case '/sitemap.xml':
      return asset(
        () => renderSitemapXml(canonicalOrigin, sitemapPaths),
        'application/xml',
        'sitemap',
        STATIC_META_CACHE,
      );
    case '/llms.txt':
      return asset(
        () =>
          renderLlmsTxt(content.exam, content.syllabus, content.questions, canonicalOrigin, {
            guideLabel: guideLabel(guideModeOf(resources)),
            plannerPath: planner ? PLAN_PATH : '',
          }),
        'text/plain',
        'llms',
        STATIC_META_CACHE,
      );
    default:
      return (
        handleContentPage(request, url, now) ??
        noStore(
          url,
          request.method === 'HEAD' ? null : renderNotFoundHtml(content.exam),
          404,
          'text/html; charset=utf-8',
        )
      );
  }
}
/** now はテストで時刻を固定するための引数。要求のクエリ・ヘッダー・環境変数からは変えられない */
export async function handleRequest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  // 本番ホストの平文 HTTP だけを転送する。ローカルやプレビューのホストは対象にしない。
  if (url.protocol === 'http:' && url.hostname === canonicalHost)
    return new Response(null, {
      status: 301,
      headers: {
        ...securityHeaders,
        Location: `${canonicalOrigin}${path}${url.search}`,
        'Cache-Control': 'no-store',
      },
    });
  const readable = request.method === 'GET' || request.method === 'HEAD';
  if (!path.startsWith('/api/'))
    return readable
      ? handlePage(request, url, now)
      : fail(url, 'メソッドが許可されていません', 405, { Allow: 'GET, HEAD' });
  if (readable && path === '/api/health')
    return request.method === 'HEAD'
      ? noStore(url, null)
      : json(url, { ok: true, exam: __EXAM__, questionCount: questions.size, version: '0.1.0' });
  if (readable && path === '/api/content')
    return publicCached(
      request,
      url,
      contentJson,
      'application/json; charset=utf-8',
      'content',
      REVALIDATE_CACHE,
      NOINDEX,
    );
  const authError = await authorized(request, url, env);
  if (authError) return authError;
  const reply = (value: unknown): Response => json(url, value, 200, VARY_AUTH);
  const reject = (message: string, status = 400): Response => fail(url, message, status, VARY_AUTH);
  try {
    if (request.method === 'GET' && path === '/api/auth/check') return reply({ ok: true });
    if (request.method === 'GET' && path === '/api/progress') return reply(await progress(env.DB));
    if (request.method === 'DELETE' && path === '/api/progress') {
      if (request.headers.get('X-Confirm') !== 'reset') return reject('リセット確認ヘッダが必要です');
      await writeBatches(
        env.DB,
        ['attempts', 'srs_state', 'sessions', 'retention_checks'].map((table) =>
          env.DB.prepare(`DELETE FROM ${table} WHERE exam=?`).bind(__EXAM__),
        ),
      );
      return reply({ ok: true });
    }
    if (request.method === 'POST' && path === '/api/attempts') {
      const body = await parseBody(request);
      const items = Array.isArray(body) ? body : [body];
      if (!items.length || items.length > 500 || !items.every(isAttempt))
        return reject('解答データが不正です');
      return reply({ states: await recordAttempts(env.DB, items as Attempt[]) });
    }
    if (request.method === 'POST' && path === '/api/sessions') {
      const body = await parseBody(request);
      if (!isSession(body)) return reject('セッションデータが不正です');
      await writeBatches(env.DB, [sessionStatement(env.DB, body)]);
      return reply({ ok: true });
    }
    if (request.method === 'POST' && path === '/api/import') {
      const body = await parseBody(request);
      if (
        !isObject(body) ||
        !Array.isArray(body.attempts) ||
        !Array.isArray(body.sessions) ||
        body.attempts.length > IMPORT_LIMITS.attempts ||
        body.sessions.length > IMPORT_LIMITS.sessions ||
        !body.attempts.every(isAttempt) ||
        !body.sessions.every(isSession)
      )
        return reject('取り込みデータが不正です');
      const attempts = body.attempts as Attempt[];
      await recordAttempts(env.DB, attempts, body.sessions as Session[]);
      return reply({ ok: true, attempts: attempts.length, sessions: body.sessions.length });
    }
    return reject('見つかりません', 404);
  } catch {
    return reject('サーバー処理に失敗しました', 500);
  }
}
// Workers は第 3 引数に ExecutionContext を渡す。時刻と取り違えないよう、必ず 2 引数で呼ぶ。
export default {
  fetch: (request: Request, env: Env) => handleRequest(request, env),
} satisfies ExportedHandler<Env>;
