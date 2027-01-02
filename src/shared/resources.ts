import type { ExamId } from './types';

export type ResourceCategory = 'book' | 'course' | 'digital_material' | 'official_reference';
export type ApprovalStatus = 'pending_human_approval' | 'approved';
export type ResourceItem = {
  id: string;
  category: ResourceCategory;
  title: string;
  provider: string;
  description: string;
  /** 成果報酬リンクや有料教材は true。未承認の間は URL を一切書けない */
  isCommercial: boolean;
  approvalStatus: ApprovalStatus;
  officialUrl?: string;
  affiliateUrl?: string;
  approvedAt?: string;
  approvedBy?: string;
};
export type GuideTransitionNotice = {
  heading: string;
  verifiedAt: string;
  summary: string;
  points: string[];
  references: { label: string; url: string }[];
};
/** 公表済みの試験日程。現在の状態（受付中など）は日付から求めるため、ここには書かない */
export type ExamSchedule = {
  heading: string;
  verifiedAt: string;
  applicationStart: string;
  applicationEnd: string;
  sessions: { label: string; start: string; end: string }[];
  specialExam: { label: string; date: string; note: string };
  notes: string[];
  sourceUrl: string;
  sourceLabel: string;
  plannerPath?: string;
};
export type GuideRoadmapStep = { phase: string; goal: string; recommendedAction: string; linkPath?: string };
export type ExamResources = {
  exam: ExamId;
  updatedAt: string;
  title: string;
  seoDescription: string;
  overview: string[];
  transitionNotice?: GuideTransitionNotice;
  examSchedule?: ExamSchedule;
  roadmap: GuideRoadmapStep[];
  resources: ResourceItem[];
};

/**
 * 参照リンクの行き先として認めるホスト。完全一致だけを許し、拒否リストは使わない。
 * 追加するときは PR で確認する。通販・成果報酬・短縮 URL のホストは加えない。
 */
export const OFFICIAL_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'www.ipa.go.jp',
  'www.meti.go.jp',
  'www.jstqb.jp',
  'jstqb.jp',
  'www.istqb.org',
  'istqb.org',
]);

export function isSafeHttpsUrl(
  raw: unknown,
  options: { allowedHosts?: ReadonlySet<string>; forbidQuery?: boolean } = {},
): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 512 || /[\s\p{Cc}]/u.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  // 認証情報は「https://www.ipa.go.jp@example.com/」のような偽装に使われるため拒否する。
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (options.forbidQuery && url.search) return false;
  return !options.allowedHosts || options.allowedHosts.has(url.hostname);
}
export const isSafeOfficialUrl = (raw: unknown): raw is string =>
  isSafeHttpsUrl(raw, { allowedHosts: OFFICIAL_ALLOWED_HOSTS, forbidQuery: true });

const GUIDE_APP_PATHS: readonly string[] = ['/', '/#practice', '/#mock', '/#review', '/#syllabus'];
export function isAllowedGuideLinkPath(path: unknown, topicIds: ReadonlySet<string>): path is string {
  return (
    typeof path === 'string' &&
    (GUIDE_APP_PATHS.includes(path) ||
      (path.startsWith('/topics/') && topicIds.has(path.slice('/topics/'.length))))
  );
}
/** 合格プランナーへの案内は応用情報の /plan だけを認める */
export const isAllowedPlannerPath = (exam: ExamId, path: unknown): path is '/plan' =>
  exam === 'ap' && path === '/plan';
/** リンクと PR 表示の対象になる、人が承認した商用の教材 */
export const isApprovedCommercial = (item: ResourceItem): item is ResourceItem & { affiliateUrl: string } =>
  item.isCommercial === true && item.approvalStatus === 'approved' && isSafeHttpsUrl(item.affiliateUrl);

/** アプリ画面に出す導線の種類。HTML の data-guide で渡す */
export type GuideMode = 'none' | 'guide' | 'guide-resources';
export function guideModeOf(resources: ExamResources | null | undefined): GuideMode {
  if (!resources) return 'none';
  return resources.resources.some(isApprovedCommercial) ? 'guide-resources' : 'guide';
}
/** アプリ画面のナビの項目名と衝突しないリンク名。導線を出さない場合は空文字 */
export function guideLabel(mode: string): string {
  return mode === 'guide' ? '試験ガイド' : mode === 'guide-resources' ? '試験ガイド・参考教材' : '';
}

/** ビルド時に、許可した項目だけを写し直す。未承認の商用枠は存在ごと配信物から除く */
export function sanitizeResourcesForBundle(
  source: ExamResources,
  topicIds: ReadonlySet<string>,
): ExamResources {
  const notice = source.transitionNotice;
  const schedule = source.examSchedule;
  return {
    exam: source.exam,
    updatedAt: source.updatedAt,
    title: source.title,
    seoDescription: source.seoDescription,
    overview: [...source.overview],
    ...(notice && {
      transitionNotice: {
        heading: notice.heading,
        verifiedAt: notice.verifiedAt,
        summary: notice.summary,
        points: [...notice.points],
        references: notice.references
          .filter(({ url }) => isSafeOfficialUrl(url))
          .map(({ label, url }) => ({ label, url })),
      },
    }),
    ...(schedule && {
      examSchedule: {
        heading: schedule.heading,
        verifiedAt: schedule.verifiedAt,
        applicationStart: schedule.applicationStart,
        applicationEnd: schedule.applicationEnd,
        sessions: schedule.sessions.map(({ label, start, end }) => ({ label, start, end })),
        specialExam: {
          label: schedule.specialExam.label,
          date: schedule.specialExam.date,
          note: schedule.specialExam.note,
        },
        notes: [...schedule.notes],
        sourceUrl: isSafeOfficialUrl(schedule.sourceUrl) ? schedule.sourceUrl : '',
        sourceLabel: schedule.sourceLabel,
        ...(isAllowedPlannerPath(source.exam, schedule.plannerPath) && { plannerPath: schedule.plannerPath }),
      },
    }),
    roadmap: source.roadmap.map(({ phase, goal, recommendedAction, linkPath }) => ({
      phase,
      goal,
      recommendedAction,
      ...(isAllowedGuideLinkPath(linkPath, topicIds) && { linkPath }),
    })),
    resources: source.resources
      .filter((item) => item.isCommercial === false || isApprovedCommercial(item))
      .map(({ id, category, title, provider, description, isCommercial, approvalStatus, ...urls }) => ({
        id,
        category,
        title,
        provider,
        description,
        isCommercial,
        approvalStatus,
        ...(isSafeOfficialUrl(urls.officialUrl) && { officialUrl: urls.officialUrl }),
        ...(isCommercial && { affiliateUrl: urls.affiliateUrl }),
      })),
  };
}
