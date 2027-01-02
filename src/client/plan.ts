import { evaluateApSchedule, scheduleVersion, type ApScheduleState } from '../shared/ap-schedule';
import { planAnnouncement, planOutputView, scheduleStatusView, type ViewNode } from '../shared/plan-view';
import {
  buildPlan,
  buildShareText,
  parsePlannerQuery,
  PLAN_PATH,
  PLAN_STORAGE_KEY,
  PLANNER_KEYS,
  selectableRange,
  serializePlannerQuery,
  shareIntentUrl,
  type PlannerBankSummary,
  type PlannerInput,
} from '../shared/planner';

// /plan だけで動く小さなスクリプト。入力・URL・表示のすべてを parsePlannerQuery の結果にそろえる。
declare const __PLANNER_DATA__: PlannerBankSummary;
const bank = __PLANNER_DATA__;
const WEAK_COUNT = bank.categories.length;

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`要素がありません: ${id}`);
  return found as T;
}
/** 文字列は必ずテキストノードにする。innerHTML は使わない */
function toDom(node: ViewNode): Node {
  if (typeof node === 'string') return document.createTextNode(node);
  const created = document.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attributes)) created.setAttribute(name, value);
  for (const child of node.children) created.appendChild(toDom(child));
  return created;
}

const form = element<HTMLFormElement>('plan-form');
const dateInput = element<HTMLInputElement>('plan-date');
const bdateInput = element<HTMLInputElement>('plan-bdate');
const shareUrl = element<HTMLInputElement>('share-url');
const shareStatus = element('share-status');
const origin = new URL(document.querySelector<HTMLLinkElement>('link[rel="canonical"]')!.href).origin;
const fields = (name: string): HTMLInputElement[] => [
  ...form.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`),
];

/** 条件を指定していない間は null。日付が変わったら、そのときの既定値で作り直す */
let query: string | null = null;
let version = '';

function syncDate(input: HTMLInputElement, subject: 'A' | 'B', value: string, jstDate: string): void {
  const { min, max } = selectableRange(subject, jstDate);
  input.min = min;
  input.max = max;
  // 年を 1 文字ずつ入力している途中の値を書き換えない。確定した値は欄を離れたときに合わせる。
  if (document.activeElement !== input) input.value = value;
}
function syncFields(input: PlannerInput, { jstDate, subjectA }: ApScheduleState): void {
  for (const name of ['exam', 'min', 'lvl'] as const)
    for (const field of fields(name)) field.checked = field.value === String(input[name]);
  const weak = fields('weak');
  const all = weak.filter((field) => field.checked).length === WEAK_COUNT && !input.weak.length;
  if (!all) for (const field of weak) field.checked = input.weak.some((code) => code === field.value);
  element('weak-note').hidden = !all;
  const subject = input.exam === 'b' ? 'B' : 'A';
  syncDate(dateInput, subject, input.date, jstDate);
  dateInput.previousElementSibling!.textContent = `科目${subject} の目標日`;
  dateInput.parentElement!.hidden = subject === 'A' && subjectA === 'closed';
  syncDate(bdateInput, 'B', input.bdate, jstDate);
  bdateInput.parentElement!.hidden = input.exam !== 'both';
}
function update(now = new Date()): void {
  const input = parsePlannerQuery(query ?? '', now);
  const plan = buildPlan(input, now, bank);
  const canonical = serializePlannerQuery(input);
  if (query !== null) query = canonical;
  version = scheduleVersion(plan.schedule);
  syncFields(input, plan.schedule);
  element('plan-status').replaceChildren(toDom(scheduleStatusView(plan.schedule)));
  element('plan-output').replaceChildren(...planOutputView(plan, bank).map(toDom));
  const url = `${origin}${PLAN_PATH}?${canonical}`;
  shareUrl.value = url;
  shareStatus.textContent = '';
  element<HTMLAnchorElement>('share-x').href = shareIntentUrl(buildShareText(plan, url));
  history.replaceState(history.state, '', query === null ? PLAN_PATH : `${PLAN_PATH}?${query}`);
  try {
    sessionStorage.setItem(PLAN_STORAGE_KEY, canonical);
  } catch {
    // 保存できない環境では、結果画面から既定の計画へ戻る。
  }
  if (form.dataset.ready) element('plan-live').textContent = planAnnouncement(plan);
}
function readForm(changed: string): string {
  const params = new URLSearchParams();
  for (const name of ['exam', 'min', 'lvl'])
    params.set(name, fields(name).find((field) => field.checked)?.value ?? '');
  // 科目を切り替えたら、切り替え先の既定の目標日に戻す。
  if (changed !== 'exam') {
    params.set('date', dateInput.value);
    params.set('bdate', bdateInput.value);
  }
  params.set(
    'weak',
    fields('weak')
      .filter((field) => field.checked)
      .map((field) => field.value)
      .join(','),
  );
  return params.toString();
}
/** 表示したまま日付の変わり目や申込の締切を過ぎたら作り直す */
function refreshIfStale(): void {
  const now = new Date();
  if (!document.hidden && scheduleVersion(evaluateApSchedule(now)) !== version) update(now);
}

const initial = new URLSearchParams(location.search);
if (PLANNER_KEYS.some((key) => initial.has(key))) query = initial.toString();
// 全 9 分野の指定は計画では空になるため、選択の印だけは先に付けて案内を出す。
const initialWeak = (initial.get('weak') ?? '').split(',');
for (const field of fields('weak')) field.checked = initialWeak.includes(field.value);
update();
form.dataset.ready = 'true';
element<HTMLFieldSetElement>('plan-fields').disabled = false;
const copyButton = element<HTMLButtonElement>('copy-share');
copyButton.disabled = false;

form.addEventListener('submit', (event) => event.preventDefault());
form.addEventListener('change', (event) => {
  query = readForm((event.target as HTMLInputElement).name);
  update();
});
for (const input of [dateInput, bdateInput]) input.addEventListener('blur', () => query !== null && update());
copyButton.addEventListener('click', () => {
  void (async () => {
    try {
      await navigator.clipboard.writeText(shareUrl.value);
      shareStatus.textContent = '共有用の URL をコピーしました。';
    } catch {
      shareUrl.focus();
      shareUrl.select();
      shareStatus.textContent = '自動でコピーできませんでした。選択した URL をコピーしてください。';
    }
  })();
});
window.addEventListener('pageshow', refreshIfStale);
document.addEventListener('visibilitychange', refreshIfStale);
