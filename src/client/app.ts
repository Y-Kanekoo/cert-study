import {
  RESTORE_LIMITS,
  RestoreError,
  diffProgressForImport,
  parseBackup,
  planRestore,
  type ProgressBackup,
  type RestoreMode,
} from '../shared/backup';
import {
  aggregateTopics,
  applyAttempts,
  composeMock,
  mockTypes,
  retentionRates,
  scoreHistory,
  selectRetention,
  weakTopics,
} from '../shared/study';
import { filterPracticeQuestions, type WrongPeriod } from '../shared/filters';
import { isCorrectChoice, selectedIndices } from '../shared/grading';
import { formatTopicLabel, inSubtree, topicMap } from '../shared/content';
import { serializeAttemptsCsv } from '../shared/csv';
import {
  hasPlanner,
  parsePlannerQuery,
  PLAN_PATH,
  PLAN_STORAGE_KEY,
  serializePlannerQuery,
  summarizePlannerBank,
  type DeckRequest,
  type PlannerBankSummary,
} from '../shared/planner';
import { guideLabel } from '../shared/resources';
import { defaultDisclaimer, escapeHtml as esc, renderLegalFooter } from '../shared/seo';
import {
  emptyProgress,
  type Attempt,
  type ExamConfig,
  type Progress,
  type Question,
  type Session,
  type Syllabus,
} from '../shared/types';
import { IMPORT_LIMITS } from '../shared/validation';
import { activeBookmarks, parseRawBookmarks, toggleBookmark } from './bookmarks';
import {
  CONTINUE_LIMIT,
  availableReviewQueue,
  choiceLabel,
  continuationPool,
  drawPlanDeck,
  homeStats,
  remainingMs,
  resolveDeepLink,
  resolvePlanDeck,
} from './logic';
import { restoreConfirmation, restoreNotices, writeAll } from './restore';

type Content = { exam: ExamConfig; syllabus: Syllabus; questions: Question[] };
type RunMode = 'practice' | 'review' | 'retention' | 'mock';
type Answer = { choice?: number | null; selfText?: string; selfScore?: number; elapsedMs: number };
type Run = {
  mode: RunMode;
  questions: Question[];
  current: number;
  answers: Record<string, Answer>;
  drafts: Record<string, number>;
  orders: Record<string, number[]>;
  flags: Set<string>;
  uncertain: Set<string>;
  startedAt: string;
  questionAt: number;
  gapDays?: number;
  mockId?: string;
  minutes?: number;
  passRatio?: number;
  stage: 'answering' | 'grading' | 'result';
  gradingIndex: number;
  feedback?: string;
  /** 外部リンクから始めた演習のトピック。結果画面に続きの導線を出す */
  deepLinkTopic?: string;
  /** 合格プランナーから始めた「今日の10問」の条件。結果画面に計画へ戻る導線を出す */
  plan?: DeckRequest;
};
type RunOptions = Partial<Run> & { preserveChoiceOrder?: boolean };
const SELF_SCORE_LABELS = ['できなかった', '一部できた', 'できた'];

const root = document.getElementById('app');
if (!root) throw new Error('画面の初期化に失敗しました');
// 試験ガイドの有無はビルド時に決まるため、/api/content ではなく HTML の属性で受け取る。
const guideName = guideLabel(root.dataset?.guide ?? 'none');
let content: Content;
let topicIndex: ReturnType<typeof topicMap> = new Map();
let questionIds: ReadonlySet<string> = new Set();
let progress: Progress = emptyProgress();
let mode: 'local' | 'server' = 'local';
let banner = '';
let bannerTone: 'info' | 'warn' = 'info';
let run: Run | null = null;
let tick: ReturnType<typeof setInterval> | null = null;
let progressRevision = 0;
let importing = false;
const $ = <T extends Element = Element>(selector: string): T | null => document.querySelector<T>(selector);
const pct = (value: number | null): string => (value === null ? '—' : `${Math.round(value * 100)}%`);
const now = (): string => new Date().toISOString();
const qs = (): URLSearchParams => new URLSearchParams(location.hash.slice(1).split('?')[1] ?? '');
const page = (): string => location.hash.slice(1).split('?')[0] || 'home';
const baseKey = (): string => `cert-study:${content.exam.exam}`;
const tokenKey = (): string => `${baseKey()}:token`;
const localKey = (): string => `${baseKey()}:progress`;
const bookmarksKey = (): string => `${baseKey()}:bookmarks`;
const gapKey = (): string => `${baseKey()}:gap`;
const gap = (): number => {
  const value = Number(localStorage.getItem(gapKey()));
  return [3, 7, 14, 30].includes(value) ? value : 7;
};
const saveLocal = (): void => localStorage.setItem(localKey(), JSON.stringify(progress));
function localProgress(): Progress {
  try {
    const data = JSON.parse(localStorage.getItem(localKey()) ?? 'null') as Partial<Progress> | null;
    return data
      ? {
          attempts: data.attempts ?? [],
          srs: data.srs ?? [],
          sessions: data.sessions ?? [],
          retentionChecks: data.retentionChecks ?? [],
        }
      : emptyProgress();
  } catch {
    return emptyProgress();
  }
}
// 他のタブでの変更を取りこぼさないよう、メモリに写しを持たず毎回読み直す。
const storedBookmarks = (): string[] => parseRawBookmarks(localStorage.getItem(bookmarksKey()));
const bookmarks = (): ReadonlySet<string> => activeBookmarks(storedBookmarks(), questionIds);
function bookmarkButton(questionId: string, pressed: boolean, id = ''): string {
  return `<button type="button" class="btn secondary btn-sm bookmark-btn"${id ? ` id="${id}"` : ''} data-bookmark="${esc(questionId)}" aria-pressed="${pressed}">ブックマーク</button>`;
}
/** 記述の途中の内容とフォーカスを保つため、画面は描き直さずボタンの状態だけを合わせる */
function syncBookmarkButtons(): void {
  const active = bookmarks();
  document
    .querySelectorAll<HTMLButtonElement>('[data-bookmark]')
    .forEach((button) =>
      button.setAttribute('aria-pressed', String(active.has(button.dataset.bookmark ?? ''))),
    );
}
function bindBookmarks(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-bookmark]').forEach((button) =>
    button.addEventListener('click', () => {
      const next = toggleBookmark(storedBookmarks(), button.dataset.bookmark ?? '', questionIds);
      try {
        localStorage.setItem(bookmarksKey(), JSON.stringify(next));
      } catch {
        setBanner('この端末の保存容量の制限により、ブックマークを保存できませんでした。', 'warn');
        refreshBanner();
      }
      syncBookmarkButtons();
    }),
  );
}
function token(): string {
  return localStorage.getItem(tokenKey()) ?? '';
}
async function api<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  extra?: Record<string, string>,
): Promise<T> {
  const storedToken = content ? token() : '';
  const response = await fetch(path, {
    method,
    headers: {
      ...(storedToken ? { Authorization: `Bearer ${storedToken}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({ error: '通信に失敗しました' }))) as { error?: string };
    throw new Error(data.error ?? '通信に失敗しました');
  }
  return (await response.json()) as T;
}
function setBanner(message: string, tone: typeof bannerTone): void {
  banner = message;
  bannerTone = tone;
}
function bannerHtml(): string {
  return banner ? `<div class="banner banner-${bannerTone}" role="status">${esc(banner)}</div>` : '';
}
function refreshBanner(): void {
  $('.banner')?.remove();
  $('main')?.insertAdjacentHTML('beforebegin', bannerHtml());
}
async function connect(): Promise<void> {
  if (!token()) {
    mode = 'local';
    progress = localProgress();
    setBanner('ローカルモードです。履歴はこの端末に保存されます。', 'info');
    return;
  }
  try {
    await api('/api/auth/check');
    progress = await api<Progress>('/api/progress');
    mode = 'server';
    setBanner('', 'info');
  } catch (error) {
    mode = 'local';
    progress = localProgress();
    setBanner(
      error instanceof Error && error.message === '認証が設定されていません'
        ? 'サーバー認証が未設定のため、ローカルモードで保存しています。'
        : 'サーバーに接続できないため、ローカルモードで保存しています。トークンを確認してください。',
      'warn',
    );
  }
}
function refreshIfIdle(): void {
  if (!run) render();
}
function switchToLocal(): void {
  mode = 'local';
  progress = localProgress();
  setBanner('保存に失敗したため、今回の履歴と以降の履歴をこの端末に保存します。', 'warn');
}
async function persistAttempts(attempts: Attempt[]): Promise<void> {
  if (mode === 'server') {
    applyAttempts(progress, attempts);
    const revision = ++progressRevision;
    try {
      await api('/api/attempts', 'POST', attempts);
      const serverProgress = await api<Progress>('/api/progress');
      if (revision === progressRevision && mode === 'server') progress = serverProgress;
      refreshIfIdle();
      return;
    } catch {
      switchToLocal();
    }
  }
  applyAttempts(progress, attempts);
  saveLocal();
  refreshIfIdle();
}
async function persistAttempt(attempt: Attempt): Promise<void> {
  await persistAttempts([attempt]);
}
async function persistSession(session: Session): Promise<void> {
  if (mode === 'server') {
    progress.sessions.push(session);
    const revision = ++progressRevision;
    try {
      await api('/api/sessions', 'POST', session);
      const serverProgress = await api<Progress>('/api/progress');
      if (revision === progressRevision && mode === 'server') progress = serverProgress;
      refreshIfIdle();
      return;
    } catch {
      switchToLocal();
    }
  }
  progress.sessions.push(session);
  saveLocal();
  refreshIfIdle();
}
/** 端末の履歴のうち、サーバーにない分だけを取り込む */
async function importLocal(): Promise<void> {
  // 同じタブでの二重送信を防ぐ。別のタブや端末との同時実行までは防げない。
  if (importing) return;
  importing = true;
  const button = $<HTMLButtonElement>('#import');
  if (button) button.disabled = true;
  try {
    const raw = localStorage.getItem(localKey());
    const local = localProgress();
    const revision = progressRevision;
    let latest = await api<Progress>('/api/progress');
    const { attempts, sessions, skippedAttempts, skippedSessions } = diffProgressForImport(local, latest);
    if (attempts.length > IMPORT_LIMITS.attempts || sessions.length > IMPORT_LIMITS.sessions)
      throw new Error(
        `新しい履歴が 1 回の取り込みの上限（解答 ${IMPORT_LIMITS.attempts}件・セッション ${IMPORT_LIMITS.sessions}件）を超えています`,
      );
    const hasNew = attempts.length > 0 || sessions.length > 0;
    if (hasNew) await api('/api/import', 'POST', { attempts, sessions });
    // 取り込み中に端末へ追加された履歴があれば消さない。次回も重複は除かれる。
    if (localStorage.getItem(localKey()) === raw) localStorage.removeItem(localKey());
    if (hasNew) latest = await api<Progress>('/api/progress');
    if (revision === progressRevision && mode === 'server') progress = latest;
    setBanner(
      hasNew
        ? `ローカル履歴を取り込みました（新規 解答 ${attempts.length}件・セッション ${sessions.length}件／重複除外 ${skippedAttempts + skippedSessions}件）。`
        : '取り込み対象の新しい履歴はありませんでした（サーバーと同期済み）。',
      'info',
    );
  } catch (error) {
    alert(error instanceof Error ? error.message : '取り込みに失敗しました');
  } finally {
    importing = false;
    refreshIfIdle();
  }
}
/** 書き出した JSON を端末の履歴へ戻す。検証と再計算がすべて終わるまで、現在の履歴には触れない */
async function restoreLocal(file: File, restoreMode: RestoreMode): Promise<void> {
  const ensureLocal = (): void => {
    if (mode !== 'local')
      throw new RestoreError('サーバー接続へ切り替わったためローカル復元を中止しました。');
  };
  try {
    if (file.size > RESTORE_LIMITS.bytes)
      throw new RestoreError('バックアップを復元できません: ファイルが 10 MiB を超えています');
    const data = parseBackup(await file.text(), {
      exam: content.exam.exam,
      questions: content.questions,
      mockExams: content.exam.mockExams,
    });
    ensureLocal();
    const current = { progress: localProgress(), bookmarks: storedBookmarks() };
    const plan = planRestore(data, restoreMode, current);
    if (!confirm(restoreConfirmation(restoreMode, data, current, plan))) return;
    ensureLocal();
    writeAll(localStorage, [
      [localKey(), JSON.stringify(plan.progress)],
      ...(plan.bookmarks ? [[bookmarksKey(), JSON.stringify(plan.bookmarks)] as const] : []),
    ]);
    progress = plan.progress;
    const notices = restoreNotices(data);
    setBanner(
      [`履歴を復元しました（解答 ${progress.attempts.length}件）。`, ...notices].join(' '),
      notices.length ? 'warn' : 'info',
    );
  } catch (error) {
    setBanner(
      error instanceof RestoreError
        ? error.message
        : 'ファイルを処理できませんでした。履歴は変更していません。',
      'warn',
    );
  }
  refreshIfIdle();
}
function navigate(target: string): void {
  location.hash = target;
  render();
}
function nav(): string {
  const items = [
    ['home', 'ホーム'],
    ['syllabus', 'シラバス'],
    ['practice', '練習'],
    ['review', '復習'],
    ['retention', '定着チェック'],
    ['mock', '模擬試験'],
    ['analytics', '分析'],
    ['settings', '設定'],
  ];
  return `<nav class="nav" aria-label="メイン">${items.map(([id, title]) => `<a href="#${id}" ${page() === id ? 'aria-current="page"' : ''}>${title}</a>`).join('')}</nav>`;
}
function shell(body: string): void {
  root!.innerHTML = `<div class="shell"><header class="top"><h1>${esc(content.exam.appTitle)}</h1><span class="muted">${esc(content.exam.shortName)}</span></header>${nav()}${bannerHtml()}<main>${body}</main>${renderLegalFooter(content.exam)}</div>`;
}
function home(): void {
  const stats = homeStats(progress, new Date(), content.questions);
  const source = content.syllabus.source;
  const notes = content.exam.notes.length
    ? `<section class="panel notes-panel"><h3>試験の目安・注記</h3><ul class="notes-list">${content.exam.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul></section>`
    : '';
  shell(
    `<h2>学習ダッシュボード</h2><div class="grid cards"><div class="card"><span>今日の復習</span><strong>${stats.due}問</strong></div><div class="card"><span>定着率</span><strong>${pct(stats.retentionRate)}</strong></div><div class="card"><span>解答数</span><strong>${stats.answered}問</strong></div><div class="card"><span>正答率</span><strong>${pct(stats.accuracy)}</strong></div><div class="card"><span>連続学習日数</span><strong>${stats.streak}日</strong></div></div><div class="actions"><button class="btn" data-go="practice">練習</button><button class="btn" data-go="review">復習</button><button class="btn" data-go="retention">定着チェック</button><button class="btn secondary" data-go="mock">模擬試験</button><button class="btn secondary" data-go="syllabus">シラバス</button><button class="btn secondary" data-go="analytics">分析</button></div><p class="source">基準: <a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">${esc(source.name)} ${esc(source.version)}（公式PDF）</a></p>${notes}${guideName ? `<p class="guide-link"><a href="/guide">${esc(guideName)}</a></p>` : ''}${hasPlanner(content.exam.exam) ? `<p class="guide-link"><a href="${PLAN_PATH}">合格プランナー</a></p>` : ''}${content.questions.length ? '' : '<p class="panel">検証済みの問題はまだありません。シラバスは閲覧できます。</p>'}`,
  );
  bindGo();
}
function bindGo(): void {
  document
    .querySelectorAll<HTMLElement>('[data-go]')
    .forEach((button) => button.addEventListener('click', () => navigate(button.dataset.go ?? 'home')));
}
function syllabus(): void {
  const stats = new Map(
    aggregateTopics(content.syllabus, content.questions, progress.attempts, progress.retentionChecks).map(
      (s) => [s.id, s],
    ),
  );
  const nodeHtml = (node: Syllabus['tree'][number]): string => {
    const s = stats.get(node.id);
    const children = node.children?.length
      ? `<div class="tree">${node.children.map(nodeHtml).join('')}</div>`
      : '';
    return `<details ${!node.children?.length ? 'open' : ''}><summary>${esc(node.title)}<span class="stats">${s?.questionCount ?? 0}問・正答率 ${pct(s?.accuracy ?? null)}</span></summary><button class="btn secondary" data-topic="${esc(node.id)}" ${s?.questionCount ? '' : 'disabled'}>このトピックを練習</button>${children}</details>`;
  };
  shell(`<h2>シラバス</h2><div class="panel">${content.syllabus.tree.map(nodeHtml).join('')}</div>`);
  document
    .querySelectorAll<HTMLButtonElement>('[data-topic]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        navigate(`practice?topic=${encodeURIComponent(button.dataset.topic ?? '')}`),
      ),
    );
}
function practice(): void {
  if (run?.mode === 'practice') {
    renderRun();
    return;
  }
  const params = qs();
  const topics = [...topicMap(content.syllabus).entries()].map(([id, path]) => ({
    id,
    title: path.map((n) => n.title).join(' / '),
  }));
  const options = `<option value="">すべて</option>${topics.map((t) => `<option value="${esc(t.id)}" ${params.get('topic') === t.id ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}`;
  const periods: { value: WrongPeriod; label: string }[] = [
    { value: 'ever', label: 'すべて' },
    { value: 'latest-wrong', label: '直近の回答が誤り' },
    { value: 'last-7-days', label: '7日以内' },
    { value: 'last-30-days', label: '30日以内' },
    { value: 'last-90-days', label: '90日以内' },
  ];
  shell(
    `<h2>練習</h2><form class="form panel" id="practice-form"><label>トピック<select name="topic">${options}</select></label><label>難易度<select name="difficulty"><option value="">すべて</option><option value="1">1</option><option value="2">2</option><option value="3">3</option></select></label><label class="inline"><input type="checkbox" name="unanswered">未回答のみ</label><label class="inline"><input type="checkbox" name="wrong">間違えた問題のみ</label><label>誤答の期間<select name="wrongPeriod" disabled>${periods.map((period) => `<option value="${period.value}" ${period.value === 'latest-wrong' ? 'selected' : ''}>${period.label}</option>`).join('')}</select></label><label class="inline"><input type="checkbox" name="unresolved" disabled>未克服のみ</label><label class="inline"><input type="checkbox" name="bookmarked">ブックマークのみ（${bookmarks().size}問）</label><label>問題数<input type="number" name="count" min="1" max="100" value="10"></label><button class="btn" type="submit">開始</button></form>`,
  );
  const wrongCheckbox = $<HTMLInputElement>('[name="wrong"]');
  wrongCheckbox?.addEventListener('change', () => {
    for (const name of ['wrongPeriod', 'unresolved']) {
      const field = $(`[name="${name}"]`);
      if (field && 'disabled' in field) field.disabled = !wrongCheckbox.checked;
    }
  });
  $('#practice-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const map = topicMap(content.syllabus);
    const topic = String(data.get('topic') ?? '');
    const difficulty = Number(data.get('difficulty'));
    const filtered = filterPracticeQuestions(
      content.questions,
      progress.attempts,
      {
        difficulty,
        unansweredOnly: data.has('unanswered'),
        wrongOnly: data.has('wrong'),
        wrongPeriod: periods.find((period) => period.value === data.get('wrongPeriod'))?.value,
        unresolvedOnly: data.has('unresolved'),
        bookmarkedOnly: data.has('bookmarked'),
        bookmarkedIds: bookmarks(),
      },
      now(),
    );
    const pool = filtered.filter((q) => inSubtree(q, topic, map));
    startRun('practice', shuffle(pool).slice(0, Math.min(100, Number(data.get('count')) || 10)));
  });
}
function review(): void {
  if (run?.mode === 'review') {
    renderRun();
    return;
  }
  const due = availableReviewQueue(progress.srs, now(), content.questions);
  shell(
    `<h2>復習</h2><div class="panel"><p>期限が来た問題: ${due.length}問</p><button class="btn" id="start-review" ${due.length ? '' : 'disabled'}>復習を始める</button></div>`,
  );
  $('#start-review')?.addEventListener('click', () =>
    startRun('review', due.map((s) => content.questions.find((q) => q.id === s.questionId)!).filter(Boolean)),
  );
}
function retention(): void {
  if (run?.mode === 'retention') {
    renderRun();
    return;
  }
  const pool = selectRetention(progress.srs, content.questions, gap(), now());
  shell(
    `<h2>定着チェック</h2><div class="panel"><p>最後に正解してから${gap()}日以上経過: ${pool.length}問</p><p class="muted">解説は終了後に表示します。</p><button class="btn" id="start-retention" ${pool.length ? '' : 'disabled'}>開始</button></div>`,
  );
  $('#start-retention')?.addEventListener('click', () => startRun('retention', pool, { gapDays: gap() }));
}
function mock(): void {
  if (run?.mode === 'mock') {
    renderRun();
    return;
  }
  shell(
    `<h2>模擬試験</h2><div class="grid two">${content.exam.mockExams
      .map((config) => {
        const count = content.questions.filter(
          (q) => q.section === config.section && mockTypes(config).includes(q.type),
        ).length;
        return `<div class="panel"><h3>${esc(config.name)}</h3><p>制限時間 ${config.minutes}分・収録 ${count}問</p><button class="btn" data-mock="${esc(config.id)}" ${count ? '' : 'disabled'}>開始</button></div>`;
      })
      .join('')}</div>`,
  );
  document.querySelectorAll<HTMLButtonElement>('[data-mock]').forEach((button) =>
    button.addEventListener('click', () => {
      const config = content.exam.mockExams.find((m) => m.id === button.dataset.mock);
      if (config)
        startRun('mock', composeMock(content.questions, config, content.syllabus), {
          mockId: config.id,
          minutes: config.minutes,
          passRatio: config.passRatio,
        });
    }),
  );
}
function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
function startRun(
  modeValue: RunMode,
  questions: Question[],
  { preserveChoiceOrder = false, ...options }: RunOptions = {},
): void {
  if (!questions.length) {
    alert('出題できる問題がありません');
    return;
  }
  const orders: Record<string, number[]> = {};
  for (const q of questions)
    if (q.type !== 'self') {
      const order = Array.from({ length: q.choices?.length ?? 0 }, (_, index) => index);
      orders[q.id] = preserveChoiceOrder ? order : shuffle(order);
    }
  run = {
    mode: modeValue,
    questions,
    current: 0,
    answers: {},
    drafts: {},
    orders,
    flags: new Set(),
    uncertain: new Set(),
    startedAt: now(),
    questionAt: Date.now(),
    stage: 'answering',
    gradingIndex: 0,
    ...options,
  };
  if (modeValue === 'mock') {
    tick = setInterval(() => {
      if (run?.mode === 'mock' && run.stage === 'answering') {
        const left = remainingMs(run.startedAt, run.minutes ?? 0, Date.now());
        const timer = $('#timer');
        if (timer) timer.textContent = `残り時間 ${formatTime(left)}`;
        if (left === 0) void submitRun();
      }
    }, 1000);
  }
  renderRun();
}
function formatTime(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function selected(q: Question): Answer | undefined {
  return run?.answers[q.id];
}
function isCorrect(q: Question, answer: Answer | undefined): boolean {
  return q.type === 'self' ? (answer?.selfScore ?? 0) >= 1 : isCorrectChoice(q, answer?.choice);
}
function correctChoices(q: Question, order: number[]): string {
  const indices = q.type === 'multi' ? (q.answers ?? []) : [q.answer ?? -1];
  return indices
    .map((index) => `${choiceLabel(order.indexOf(index))}. ${esc(q.choices?.[index])}`)
    .join('、');
}
function renderRun(): void {
  if (!run) return;
  if (run.stage === 'result') {
    renderResult();
    return;
  }
  if (run.stage === 'grading') {
    renderGrading();
    return;
  }
  const q = run.questions[run.current];
  const answer = selected(q);
  const draftChoice = run.drafts[q.id] ?? answer?.choice;
  const immediate = run.mode === 'practice' || run.mode === 'review';
  const feedback = immediate && run.feedback;
  const order = run.orders[q.id] ?? [];
  const choiceHtml =
    q.type === 'mcq'
      ? `<div class="choices">${order.map((original, i) => `<button class="choice ${answer?.choice === original ? 'selected' : ''} ${feedback && original === q.answer ? 'correct' : ''} ${feedback && answer?.choice === original && original !== q.answer ? 'wrong' : ''}" data-choice="${original}" ${feedback ? 'disabled' : ''}>${choiceLabel(i)}. ${esc(q.choices?.[original])}</button>`).join('')}</div>`
      : q.type === 'multi'
        ? `<fieldset class="choices multi-choices" ${feedback ? 'disabled' : ''}><legend>（${q.answers?.length ?? 0} つ選択）</legend>${order.map((original, i) => `<label class="choice ${selectedIndices(draftChoice, q.choices?.length ?? 0).includes(original) ? 'selected' : ''} ${feedback && q.answers?.includes(original) ? 'correct' : ''} ${feedback && selectedIndices(draftChoice, q.choices?.length ?? 0).includes(original) && !q.answers?.includes(original) ? 'wrong' : ''}"><input type="checkbox" data-multi="${original}" ${selectedIndices(draftChoice, q.choices?.length ?? 0).includes(original) ? 'checked' : ''}>${choiceLabel(i)}. ${esc(q.choices?.[original])}</label>`).join('')}</fieldset>${!feedback ? `<button class="btn" id="multi-answer" ${selectedIndices(draftChoice, q.choices?.length ?? 0).length === q.answers?.length ? '' : 'disabled'}>解答</button>` : ''}`
        : `<label class="form">回答<textarea id="self-text" rows="5" ${feedback ? 'disabled' : ''}>${esc(answer?.selfText ?? '')}</textarea></label>${immediate && !feedback ? '<button class="btn" id="self-reveal">模範解答を表示</button>' : ''}`;
  const notes =
    feedback && q.type !== 'self' && q.choiceNotes
      ? `<ul>${order.map((original, i) => `<li>${choiceLabel(i)}. ${esc(q.choices?.[original])}: ${esc(q.choiceNotes?.[original])}</li>`).join('')}</ul>`
      : '';
  const correctChoice = q.type !== 'self' && feedback ? `<p>正解: ${correctChoices(q, order)}</p>` : '';
  const selfFeedback =
    q.type === 'self' && feedback
      ? `<p>模範解答: ${esc(q.modelAnswer)}</p><ul>${q.rubric?.map((point) => `<li>${esc(point)}</li>`).join('') ?? ''}</ul>${answer?.selfScore === undefined ? '<div class="actions"><button class="btn secondary" data-score="0">できなかった</button><button class="btn secondary" data-score="1">一部できた</button><button class="btn secondary" data-score="2">できた</button></div>' : ''}`
      : '';
  const palette =
    run.mode === 'mock'
      ? `<div class="palette" aria-label="問題一覧">${run.questions.map((item, i) => `<button data-index="${i}" class="${i === run!.current ? 'active' : ''} ${run!.answers[item.id] ? 'answered' : ''} ${run!.flags.has(item.id) ? 'flagged' : ''}" aria-label="${i + 1}問目">${i + 1}</button>`).join('')}</div>`
      : '';
  shell(
    `<div class="panel"><div class="inline"><span>${run.current + 1} / ${run.questions.length}</span>${run.mode === 'mock' ? `<span class="timer" id="timer" role="timer" aria-label="残り時間">残り時間 ${formatTime(remainingMs(run.startedAt, run.minutes ?? 0, Date.now()))}</span>` : ''}${bookmarkButton(q.id, bookmarks().has(q.id), 'bookmark')}</div><p class="muted">${esc(formatTopicLabel(q.topic, topicIndex))}・難易度 ${q.difficulty}${q.k ? `・K${q.k}` : ''}</p><p class="question">${esc(q.question)}</p>${q.code ? `<pre class="code">${esc(q.code)}</pre>` : ''}${choiceHtml}${q.type !== 'self' && !feedback ? `<label class="inline"><input type="checkbox" id="uncertain" ${run.uncertain.has(q.id) ? 'checked' : ''}>自信なし</label>` : ''}${feedback ? `<div class="feedback"><strong>${esc(run.feedback)}</strong>${correctChoice}<p>${esc(q.explanation)}</p>${notes}${selfFeedback}</div>` : ''}<div class="actions">${run.mode === 'mock' ? `<button class="btn secondary" id="flag">${run.flags.has(q.id) ? '見直し解除' : '見直しに追加'}</button>` : ''}${immediate ? `<button class="btn" id="next" ${!answer || (q.type === 'multi' && !feedback) || (q.type === 'self' && answer.selfScore === undefined) ? 'disabled' : ''}>${run.current + 1 === run.questions.length ? '結果を見る' : '次の問題'}</button>` : `<button class="btn secondary" id="prev" ${run.current === 0 ? 'disabled' : ''}>前へ</button><button class="btn secondary" id="next" ${run.current + 1 === run.questions.length ? 'disabled' : ''}>次へ</button><button class="btn" id="submit">提出する</button>`}</div>${palette}</div>`,
  );
  bindBookmarks();
  $('#uncertain')?.addEventListener('change', (event) => {
    if ((event.target as HTMLInputElement).checked) run!.uncertain.add(q.id);
    else run!.uncertain.delete(q.id);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-choice]').forEach((button) =>
    button.addEventListener('click', () => {
      const original = Number(button.dataset.choice);
      if (immediate) void answerImmediate(q, { choice: original, elapsedMs: Date.now() - run!.questionAt });
      else {
        run!.answers[q.id] = { choice: original, elapsedMs: Date.now() - run!.questionAt };
        renderRun();
      }
    }),
  );
  document.querySelectorAll<HTMLInputElement>('[data-multi]').forEach((input) =>
    input.addEventListener('change', () => {
      const index = Number(input.dataset.multi);
      const previous = run!.drafts[q.id] ?? run!.answers[q.id]?.choice ?? 0;
      const choice = input.checked ? previous | (1 << index) : previous & ~(1 << index);
      run!.drafts[q.id] = choice;
      delete run!.answers[q.id];
      renderRun();
    }),
  );
  $('#multi-answer')?.addEventListener('click', () => {
    const choice = run!.drafts[q.id] ?? run!.answers[q.id]?.choice;
    if (selectedIndices(choice, q.choices?.length ?? 0).length !== q.answers?.length) return;
    const committed = { choice, elapsedMs: Date.now() - run!.questionAt };
    if (immediate) void answerImmediate(q, committed);
    else {
      run!.answers[q.id] = committed;
      renderRun();
    }
  });
  $('#self-reveal')?.addEventListener('click', () => {
    const text = ($<HTMLTextAreaElement>('#self-text')?.value ?? '').trim();
    if (!text) {
      alert('回答を入力してください');
      return;
    }
    run!.answers[q.id] = { selfText: text, elapsedMs: Date.now() - run!.questionAt };
    if (immediate) run!.feedback = '自己評価してください';
    renderRun();
  });
  if (!immediate && q.type === 'self')
    $('#self-text')?.addEventListener('input', (event) => {
      const text = (event.target as HTMLTextAreaElement).value;
      run!.answers[q.id] = { selfText: text, elapsedMs: Date.now() - run!.questionAt };
    });
  document.querySelectorAll<HTMLButtonElement>('[data-score]').forEach((button) =>
    button.addEventListener('click', () => {
      const score = Number(button.dataset.score);
      const previous = run!.answers[q.id];
      run!.answers[q.id] = { ...previous, selfScore: score, elapsedMs: previous.elapsedMs };
      void saveImmediate(q);
    }),
  );
  $('#flag')?.addEventListener('click', () => {
    if (run!.flags.has(q.id)) run!.flags.delete(q.id);
    else run!.flags.add(q.id);
    renderRun();
  });
  document.querySelectorAll<HTMLButtonElement>('[data-index]').forEach((button) =>
    button.addEventListener('click', () => {
      run!.current = Number(button.dataset.index);
      run!.questionAt = Date.now();
      renderRun();
    }),
  );
  $('#prev')?.addEventListener('click', () => {
    run!.current--;
    run!.questionAt = Date.now();
    renderRun();
  });
  $('#next')?.addEventListener('click', () => {
    if (run!.current + 1 === run!.questions.length) void submitRun();
    else {
      run!.current++;
      run!.questionAt = Date.now();
      run!.feedback = undefined;
      renderRun();
    }
  });
  $('#submit')?.addEventListener('click', () => {
    if (confirm('提出して採点しますか？')) void submitRun();
  });
}
async function answerImmediate(q: Question, answer: Answer): Promise<void> {
  if (!run) return;
  run.answers[q.id] = answer;
  run.feedback = isCorrect(q, answer) ? '正解' : '不正解';
  renderRun();
  await saveImmediate(q);
}
async function saveImmediate(q: Question): Promise<void> {
  const current = run;
  if (!current) return;
  const answer = current.answers[q.id];
  await persistAttempt(makeAttempt(q, answer));
  if (run === current) {
    if (q.type === 'self') current.feedback = answer.selfScore === 0 ? '不正解' : '正解';
    renderRun();
  }
}
function makeAttempt(q: Question, answer: Answer | undefined): Attempt {
  const correct = isCorrect(q, answer);
  return {
    questionId: q.id,
    mode: run!.mode,
    correct,
    choice: q.type !== 'self' ? (answer?.choice ?? null) : null,
    selfScore: q.type === 'self' ? (answer?.selfScore ?? 0) : null,
    lowConfidence: run!.uncertain.has(q.id),
    gapDays: run!.mode === 'retention' ? run!.gapDays : null,
    elapsedMs: Math.max(0, Math.min(86400000, answer?.elapsedMs ?? 0)),
    createdAt: now(),
  };
}
async function submitRun(): Promise<void> {
  if (!run || run.stage !== 'answering') return;
  const current = run;
  if (tick) {
    clearInterval(tick);
    tick = null;
  }
  if (current.mode === 'mock' || current.mode === 'retention') {
    const self = current.questions.filter((q) => q.type === 'self' && current.answers[q.id]?.selfText);
    if (self.length) {
      current.stage = 'grading';
      current.gradingIndex = 0;
      renderRun();
      return;
    }
    await persistAttempts(current.questions.map((q) => makeAttempt(q, current.answers[q.id])));
  }
  const correct = current.questions.filter((q) => {
    const a = current.answers[q.id];
    return isCorrect(q, a);
  }).length;
  const session: Session = {
    kind: current.mode === 'mock' ? 'mock' : 'practice',
    mockId: current.mockId ?? null,
    startedAt: current.startedAt,
    finishedAt: now(),
    total: current.questions.length,
    correct,
    scoreRatio: correct / current.questions.length,
    passed: current.mode === 'mock' ? correct / current.questions.length >= (current.passRatio ?? 0.6) : null,
    detail: {
      mode: current.mode,
      ...(current.plan && {
        source: 'plan',
        answeredAll: current.questions.every((q) => current.answers[q.id] !== undefined),
      }),
      questionIds: current.questions.map((q) => q.id),
      flaggedIds: [...current.flags],
    },
  };
  await persistSession(session);
  if (run === current) {
    current.stage = 'result';
    renderRun();
  }
}
function renderGrading(): void {
  const self = run!.questions.filter((q) => q.type === 'self' && run!.answers[q.id]?.selfText);
  const q = self[run!.gradingIndex];
  if (!q) {
    void finishGrading();
    return;
  }
  shell(
    `<h2>自己評価 ${run!.gradingIndex + 1}/${self.length}</h2><div class="panel"><p class="question">${esc(q.question)}</p><h3>あなたの回答</h3><p>${esc(run!.answers[q.id].selfText)}</p><h3>模範解答</h3><p>${esc(q.modelAnswer)}</p><h3>採点観点</h3><ul>${q.rubric?.map((point) => `<li>${esc(point)}</li>`).join('') ?? ''}</ul><div class="actions"><button class="btn secondary" data-grade="0">できなかった</button><button class="btn secondary" data-grade="1">一部できた</button><button class="btn secondary" data-grade="2">できた</button></div></div>`,
  );
  document.querySelectorAll<HTMLButtonElement>('[data-grade]').forEach((button) =>
    button.addEventListener('click', () => {
      run!.answers[q.id].selfScore = Number(button.dataset.grade);
      run!.gradingIndex++;
      renderRun();
    }),
  );
}
async function finishGrading(): Promise<void> {
  const current = run!;
  await persistAttempts(current.questions.map((q) => makeAttempt(q, current.answers[q.id])));
  current.stage = 'answering';
  await submitRunAfterGrading(current);
}
async function submitRunAfterGrading(current: Run): Promise<void> {
  const correct = current.questions.filter((q) => {
    const a = current.answers[q.id];
    return isCorrect(q, a);
  }).length;
  await persistSession({
    kind: current.mode === 'mock' ? 'mock' : 'practice',
    mockId: current.mockId ?? null,
    startedAt: current.startedAt,
    finishedAt: now(),
    total: current.questions.length,
    correct,
    scoreRatio: correct / current.questions.length,
    passed: current.mode === 'mock' ? correct / current.questions.length >= (current.passRatio ?? 0.6) : null,
    detail: {
      mode: current.mode,
      questionIds: current.questions.map((q) => q.id),
      flaggedIds: [...current.flags],
    },
  });
  if (run === current) {
    current.stage = 'result';
    renderRun();
  }
}
function selfReview(q: Question, answer: Answer | undefined): string {
  const label = answer?.selfText ? SELF_SCORE_LABELS[answer.selfScore ?? 0] : '未回答';
  return `<div class="self-review"><p><strong>自己評価:</strong> ${esc(label)}</p><p><strong>あなたの回答</strong></p><p class="self-text">${esc(answer?.selfText || '（未回答）')}</p><p><strong>模範解答</strong></p><p class="self-text">${esc(q.modelAnswer)}</p><p><strong>採点観点</strong></p><ul>${(q.rubric ?? []).map((point) => `<li>${esc(point)}</li>`).join('')}</ul></div>`;
}
function renderResult(): void {
  const current = run!;
  const correct = current.questions.filter((q) => {
    const a = current.answers[q.id];
    return isCorrect(q, a);
  }).length;
  const rest = current.deepLinkTopic
    ? continuationPool(current.deepLinkTopic, current.questions, content.questions)
    : [];
  const continueCount = Math.min(CONTINUE_LIMIT, rest.length);
  const followUp = current.plan
    ? `<button class="btn" id="next-deck">別の10問を解く</button><a class="btn secondary" href="${esc(plannerReturnPath())}">合格プランナーに戻る</a>`
    : current.deepLinkTopic
      ? `${continueCount ? `<button class="btn" id="continue-topic">同じ分野を続けて${continueCount}問解く</button>` : '<p class="muted">この分野のほかの問題はありません。</p>'}<button class="btn secondary" id="go-home">トップへ</button>`
      : '';
  const marked = bookmarks();
  const majors = content.syllabus.tree
    .map((node) => {
      const items = current.questions.filter((q) => topicIndex.get(q.topic)?.[0]?.id === node.id);
      const hits = items.filter((q) => {
        const a = current.answers[q.id];
        return isCorrect(q, a);
      }).length;
      return items.length
        ? `<li>${esc(node.title)}: ${hits}/${items.length}（${pct(hits / items.length)}）</li>`
        : '';
    })
    .join('');
  shell(
    `<h2>結果</h2><div class="panel"><p class="result ${correct / current.questions.length >= (current.passRatio ?? 0.6) ? 'good' : 'bad'}">${correct}/${current.questions.length}問正解（${pct(correct / current.questions.length)}）</p>${current.mode === 'mock' ? `<p>合否目安: ${correct / current.questions.length >= (current.passRatio ?? 0.6) ? '合格圏' : '要復習'}</p>` : ''}<h3>分野別</h3><ul>${majors}</ul><h3>解答と解説</h3><ol>${current.questions
      .map((q) => {
        const a = current.answers[q.id];
        const hit = isCorrect(q, a);
        return `<li><strong>${esc(q.question)}</strong> ${bookmarkButton(q.id, marked.has(q.id))}<p class="${hit ? 'good' : 'bad'}">${hit ? '正解' : '不正解'}${q.type !== 'self' ? `・正解: ${correctChoices(q, current.orders[q.id] ?? [])}` : ''}</p>${q.type === 'self' ? selfReview(q, a) : ''}<p>${esc(q.explanation)}</p>${q.type !== 'self' && q.choiceNotes ? `<ul>${(current.orders[q.id] ?? []).map((original, i) => `<li>${choiceLabel(i)}. ${esc(q.choices?.[original])}: ${esc(q.choiceNotes?.[original])}</li>`).join('')}</ul>` : ''}</li>`;
      })
      .join(
        '',
      )}</ol><div class="actions">${followUp}<button class="btn${followUp ? ' secondary' : ''}" id="end-run">戻る</button></div></div>`,
  );
  bindBookmarks();
  $('#continue-topic')?.addEventListener('click', () =>
    startRun('practice', shuffle(rest).slice(0, continueCount)),
  );
  const { plan } = current;
  if (plan)
    $('#next-deck')?.addEventListener('click', () => {
      const avoid = new Set(current.questions.map((q) => q.id));
      startRun(
        'practice',
        drawPlanDeck(
          plan,
          content.questions,
          topicIndex,
          progress.attempts,
          plannerBank(),
          Math.random,
          avoid,
        ),
        { plan },
      );
    });
  $('#go-home')?.addEventListener('click', () => {
    run = null;
    navigate('home');
  });
  $('#end-run')?.addEventListener('click', () => {
    const target = current.mode;
    run = null;
    navigate(target);
  });
}
function analytics(): void {
  const stats = aggregateTopics(
    content.syllabus,
    content.questions,
    progress.attempts,
    progress.retentionChecks,
  );
  const weak = weakTopics(stats);
  const majors = stats.filter((s) => s.level === 0);
  const rates = retentionRates(progress.retentionChecks);
  const scores = scoreHistory(progress.sessions);
  const points = scores
    .map((s, i) => `${scores.length === 1 ? 50 : 5 + (i * 90) / (scores.length - 1)},${95 - s.score * 90}`)
    .join(' ');
  shell(
    `<h2>分析</h2><div class="grid two"><section class="panel"><h3>弱点トピック</h3>${weak.length ? `<ul class="list">${weak.map((s) => `<li>${esc(s.title)}・直近 ${pct(s.recentAccuracy)} <button class="btn secondary" data-weak="${esc(s.id)}">練習</button></li>`).join('')}</ul>` : '<p>分析に必要な解答がまだありません。</p>'}</section><section class="panel"><h3>大分類別正答率</h3>${majors.map((s) => `<div>${esc(s.title)} ${pct(s.accuracy)}<progress value="${s.accuracy ?? 0}" max="1">${pct(s.accuracy)}</progress></div>`).join('')}</section><section class="panel"><h3>模擬試験スコア推移</h3>${scores.length ? `<svg viewBox="0 0 100 100" role="img" aria-label="模擬試験スコア推移"><polyline points="${points}" fill="none" stroke="currentColor" stroke-width="2"/><line x1="5" y1="95" x2="95" y2="95" stroke="currentColor"/></svg><p>最新 ${pct(scores.at(-1)?.score ?? null)}</p>` : '<p>模擬試験の履歴はありません。</p>'}</section><section class="panel"><h3>定着率</h3>${rates.map((r) => `<p>${r.gapDays}日: ${r.total ? pct(r.rate) : '—'}（${r.total}問）</p>`).join('')}</section></div>`,
  );
  document
    .querySelectorAll<HTMLButtonElement>('[data-weak]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        navigate(`practice?topic=${encodeURIComponent(button.dataset.weak ?? '')}`),
      ),
    );
}
function settings(): void {
  const local = localProgress();
  shell(
    `<h2>設定</h2><div class="grid two"><section class="panel"><h3>サーバー接続</h3><form class="form" id="token-form"><label>アクセストークン<input name="token" type="password" autocomplete="off" placeholder="${token() ? '保存済み' : 'トークンを入力'}"></label><button class="btn" type="submit">保存して接続</button></form><p>現在: ${mode === 'server' ? 'サーバー保存' : 'ローカル保存'}</p><button class="btn secondary" id="import" ${mode === 'server' && !importing && (local.attempts.length || local.sessions.length) ? '' : 'disabled'}>サーバーへ取り込み（${local.attempts.length}件）</button></section><section class="panel"><h3>学習設定</h3><label class="form">定着チェックの間隔<select id="gap">${[3, 7, 14, 30].map((value) => `<option value="${value}" ${gap() === value ? 'selected' : ''}>${value}日</option>`).join('')}</select></label><div class="actions"><button class="btn secondary" id="export">履歴を JSON で書き出す</button><button class="btn secondary" id="export-csv">回答履歴をCSVで書き出す</button><button class="btn danger" id="reset">履歴をリセット</button></div></section><section class="panel"><h3>JSON から復元</h3><label class="form">復元の方法<select id="restore-mode"><option value="replace">現在の履歴を上書きする</option><option value="merge">現在の履歴に追加する（重複は除く）</option></select></label><div class="actions"><button class="btn secondary" id="restore-local" ${mode === 'local' ? '' : 'disabled'}>JSON ファイルを選ぶ</button><input type="file" id="restore-file" accept=".json,application/json" aria-label="復元する JSON ファイル" hidden></div><p class="muted">${mode === 'local' ? '書き出した JSON の履歴とブックマークを、この端末に戻します。' : 'ローカル保存モードで利用できます（サーバー接続中は利用できません）'}</p></section><section class="panel"><h3>出典・版</h3><p>${esc(content.syllabus.source.name)} ${esc(content.syllabus.source.version)}</p><p><a href="${esc(content.syllabus.source.url)}" target="_blank" rel="noopener noreferrer">原典を見る</a></p><p><a href="/sources.md" target="_blank" rel="noopener noreferrer">出典一覧</a></p>${guideName ? `<p><a href="/guide">${esc(guideName)}</a></p>` : ''}${hasPlanner(content.exam.exam) ? `<p><a href="${PLAN_PATH}">合格プランナー</a></p>` : ''}<p class="muted">${esc(defaultDisclaimer(content.exam))}</p>${content.exam.copyrightNotice ? `<p class="muted">${esc(content.exam.copyrightNotice)}</p>` : ''}</section></div>`,
  );
  $('#token-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget as HTMLFormElement).get('token') ?? '').trim();
    if (value) localStorage.setItem(tokenKey(), value);
    void connect().then(render);
  });
  $('#gap')?.addEventListener('change', (event) =>
    localStorage.setItem(gapKey(), (event.target as HTMLSelectElement).value),
  );
  $('#import')?.addEventListener('click', () => void importLocal());
  $('#restore-local')?.addEventListener('click', () => $<HTMLInputElement>('#restore-file')?.click());
  $('#restore-file')?.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const restoreMode =
      ($('#restore-mode') as HTMLSelectElement | null)?.value === 'merge' ? 'merge' : 'replace';
    // 同じファイルを続けて選んでも change が起きるよう、終わったら選択を空に戻す。
    void restoreLocal(file, restoreMode).finally(() => (input.value = ''));
  });
  $('#export')?.addEventListener('click', () => {
    const backup: ProgressBackup = {
      schemaVersion: 1,
      exam: content.exam.exam,
      source: mode,
      ...progress,
      bookmarks: storedBookmarks(),
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${content.exam.exam}-progress.json`;
    link.click();
    URL.revokeObjectURL(link.href);
    if (
      progress.attempts.length > IMPORT_LIMITS.attempts ||
      progress.sessions.length > IMPORT_LIMITS.sessions
    ) {
      setBanner(
        'JSON を書き出しました（サーバー取り込みの 1 回あたり上限を超える件数のため、ローカル復元用として保管してください）。',
        'warn',
      );
      refreshBanner();
    }
  });
  $('#export-csv')?.addEventListener('click', () => {
    const blob = new Blob([serializeAttemptsCsv(progress.attempts, content.questions, content.syllabus)], {
      type: 'text/csv;charset=utf-8',
    });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${content.exam.exam}-attempts.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  });
  $('#reset')?.addEventListener('click', () => {
    if (!confirm('すべての学習履歴とブックマークを削除します。よろしいですか？')) return;
    void (async () => {
      if (mode === 'server') {
        try {
          await api('/api/progress', 'DELETE', undefined, { 'X-Confirm': 'reset' });
        } catch (error) {
          alert(error instanceof Error ? error.message : '削除に失敗しました');
          return;
        }
      }
      localStorage.removeItem(localKey());
      localStorage.removeItem(bookmarksKey());
      progress = emptyProgress();
      render();
    })();
  });
}
function render(): void {
  if (!content) return;
  const route = page();
  if (run && route !== run.mode) {
    if (tick) clearInterval(tick);
    tick = null;
    run = null;
  }
  switch (route) {
    case 'syllabus':
      syllabus();
      break;
    case 'practice':
      practice();
      break;
    case 'review':
      review();
      break;
    case 'retention':
      retention();
      break;
    case 'mock':
      mock();
      break;
    case 'analytics':
      analytics();
      break;
    case 'settings':
      settings();
      break;
    default:
      home();
  }
}
/** 履歴 API のない環境では、URL を書き換えずに続ける */
function replaceUrl(next: string): void {
  if (typeof history !== 'undefined' && typeof history.replaceState === 'function')
    history.replaceState(null, '', next);
}
/**
 * 外部リンクで指定された問題を 1 問だけ始める。再読み込みで同じ問題が再び始まり
 * 履歴が重複しないよう、見つかったかどうかによらず URL から指定を先に消す。
 */
function openDeepLink(): boolean {
  if (!['home', 'practice'].includes(page())) return false;
  const { question, hadParam } = resolveDeepLink(location.hash, location.search ?? '', content.questions);
  if (!hadParam) return false;
  replaceUrl(question ? '/#practice' : '/');
  if (!question) return false;
  // 投稿や公開ページで見た並びのまま解けるよう、選択肢は元の順序で出す。
  startRun('practice', [question], { deepLinkTopic: question.topic, preserveChoiceOrder: true });
  return true;
}
const plannerBank = (): PlannerBankSummary =>
  summarizePlannerBank(content.exam, content.syllabus, content.questions);
/** 結果画面から戻る計画。保存した条件も URL と同じ検証を通し、使えなければ既定の計画に戻す */
function plannerReturnPath(): string {
  try {
    const saved = sessionStorage.getItem(PLAN_STORAGE_KEY);
    if (saved) return `${PLAN_PATH}?${serializePlannerQuery(parsePlannerQuery(saved, new Date()))}`;
  } catch {
    // sessionStorage を使えない環境では、条件のない計画へ戻す。
  }
  return PLAN_PATH;
}
/** 合格プランナーの「今日の10問」を始める。再読み込みで別の10問が始まらないよう、指定を先に消す */
function openPlanDeck(): boolean {
  if (!hasPlanner(content.exam.exam)) return false;
  const deck = resolvePlanDeck(
    location.hash,
    content.questions,
    topicIndex,
    progress.attempts,
    plannerBank(),
    Math.random,
  );
  if (!deck) return false;
  replaceUrl('/#practice');
  // 模擬試験の途中で始めたときは、残り時間の計測を止めてから切り替える。
  if (tick) clearInterval(tick);
  tick = null;
  startRun('practice', deck.questions, { plan: deck.request });
  return true;
}
async function init(): Promise<void> {
  try {
    const pendingToken = location.hash.startsWith('#token=')
      ? decodeURIComponent(location.hash.slice(7))
      : null;
    if (pendingToken !== null) replaceUrl(`${location.pathname}${location.search}`);
    content = await api<Content>('/api/content');
    topicIndex = topicMap(content.syllabus);
    questionIds = new Set(content.questions.map((question) => question.id));
    if (pendingToken !== null) localStorage.setItem(tokenKey(), pendingToken);
    await connect();
    if (!openPlanDeck() && !openDeepLink()) render();
    // 別のタブでの付け外しを、この画面のボタンにも反映する。
    window.addEventListener('storage', syncBookmarkButtons);
    window.addEventListener('hashchange', () => {
      if (!openPlanDeck()) render();
    });
  } catch {
    root!.textContent = 'コンテンツを読み込めませんでした。再読み込みしてください。';
  }
}
void init();
