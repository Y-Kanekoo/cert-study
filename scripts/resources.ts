import {
  isAllowedGuideLinkPath,
  isSafeHttpsUrl,
  isSafeOfficialUrl,
  type ExamResources,
  type ResourceItem,
} from '../src/shared/resources';
import { FORBIDDEN_LEGAL_WORDS } from '../src/shared/seo';
import type { ExamId } from '../src/shared/types';

const URL_KEYS = ['officialUrl', 'affiliateUrl', 'url'];

/** 文字列の項目をすべて、置き場所の名前と一緒に取り出す */
function strings(value: unknown, path = '', key = ''): { path: string; key: string; text: string }[] {
  if (typeof value === 'string') return [{ path, key, text: value }];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([name, child]) =>
    strings(child, path ? `${path}.${name}` : name, Array.isArray(value) ? key : name),
  );
}
function validateItem(item: ResourceItem): string[] {
  const errors: string[] = [];
  const approved = item.approvalStatus === 'approved';
  const has = (key: keyof ResourceItem): boolean => item[key] !== undefined;
  if (item.isCommercial && !approved) {
    for (const key of ['officialUrl', 'affiliateUrl', 'approvedAt', 'approvedBy'] as const)
      if (has(key)) errors.push(`未承認の商用枠に ${key} は設定できません`);
  } else if (item.isCommercial) {
    if (!isSafeHttpsUrl(item.affiliateUrl)) errors.push('承認済みの商用枠の affiliateUrl が不正です');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(item.approvedAt ?? '')) errors.push('承認日（approvedAt）が不正です');
    if (!item.approvedBy?.trim()) errors.push('承認者（approvedBy）がありません');
  } else
    for (const key of ['affiliateUrl', 'approvedAt', 'approvedBy'] as const)
      if (has(key)) errors.push(`非商用の資料に ${key} は設定できません`);
  if (has('officialUrl') && !isSafeOfficialUrl(item.officialUrl))
    errors.push('officialUrl が許可したホストの https URL（クエリなし）ではありません');
  return errors;
}

/** スキーマでは表せない、リンクの承認状態・行き先・文言の規則を調べる */
export function validateResources(
  resources: ExamResources,
  exam: ExamId,
  topicIds: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  if (resources.exam !== exam) errors.push('exam が置き場所の試験と一致しません');
  for (const item of resources.resources) {
    if (ids.has(item.id)) errors.push(`${item.id}: ID が重複しています`);
    ids.add(item.id);
    errors.push(...validateItem(item).map((message) => `${item.id}: ${message}`));
  }
  for (const { label, url } of resources.transitionNotice?.references ?? [])
    if (!isSafeOfficialUrl(url))
      errors.push(`参照「${label}」が許可したホストの https URL（クエリなし）ではありません`);
  for (const { phase, linkPath } of resources.roadmap)
    if (linkPath !== undefined && !isAllowedGuideLinkPath(linkPath, topicIds))
      errors.push(`手順「${phase}」の linkPath が許可した行き先ではありません`);
  for (const { path, key, text } of strings(resources)) {
    for (const word of FORBIDDEN_LEGAL_WORDS)
      if (text.includes(word)) errors.push(`${path} に禁止語「${word}」が含まれます`);
    if (!URL_KEYS.includes(key) && /https?:\/\//i.test(text)) errors.push(`${path} に URL が含まれます`);
  }
  return errors.map((message) => `${exam}: resources.json: ${message}`);
}
