import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { buildWorker, loadAssets, renderIndexHtml } from '../scripts/build-worker';
import { exams, loadExam } from '../scripts/content';
import {
  createCanvas,
  drawText,
  encodePng,
  GLYPHS,
  rasterizeOgCard,
  rasterizePlanOgCard,
  renderOgCard,
  renderPlanOgCard,
  textWidth,
} from '../scripts/og-card';
import { topicMap } from '../src/shared/content';
import {
  FORBIDDEN_LEGAL_WORDS,
  OG_IMAGE,
  ogImageAlt,
  renderIconSvg,
  renderNotFoundHtml,
} from '../src/shared/seo';
import type { ExamConfig, ExamId } from '../src/shared/types';
import { renderGuidePage } from '../src/worker/guide';
import { renderQuestionPage, renderTopicPage } from '../src/worker/ssr';

type Fetch = (request: Request, env: { DB: D1Database; TOKEN_SHA256: string }) => Promise<Response>;

const MAX_CARD_BYTES = 10_000;
/** 生成側の node:zlib crc32 とは別に、仕様の多項式から求める */
function crcOf(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function readChunks(png: Uint8Array): { type: string; body: Uint8Array }[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: { type: string; body: Uint8Array }[] = [];
  let offset = 8;
  while (offset < png.length) {
    const end = offset + 8 + view.getUint32(offset);
    expect(view.getUint32(end)).toBe(crcOf(png.subarray(offset + 4, end)));
    chunks.push({
      type: new TextDecoder().decode(png.subarray(offset + 4, offset + 8)),
      body: png.subarray(offset + 8, end),
    });
    offset = end + 4;
  }
  expect(offset).toBe(png.length);
  return chunks;
}
function contrast(a: readonly number[], b: readonly number[]): number {
  const [dark, light] = [a, b]
    .map((color) => {
      const [red, green, blue] = color.map((value) => {
        const ratio = value / 255;
        return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    })
    .sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}
const metaTags = (html: string): Record<string, string> =>
  Object.fromEntries(
    [...html.matchAll(/<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)" \/>/g)].map(
      ([, key, value]) => [key, value],
    ),
  );
/** OGP を出す 4 種類のページ */
async function renderPages(exam: ExamId, override: Partial<ExamConfig> = {}): Promise<[string, string][]> {
  const [{ html }, loaded] = await Promise.all([loadAssets(), loadExam(exam)]);
  const { syllabus, questions, resources } = loaded;
  const config = { ...loaded.config, ...override };
  const content = { exam: config, syllabus, questions };
  const topics = topicMap(syllabus);
  const [question] = questions;
  return [
    ['/', renderIndexHtml(html, config, syllabus, questions.length)],
    ['/guide', renderGuidePage(resources!, content, config.publicUrl, topics)],
    ['/q/:id', renderQuestionPage(question, content, config.publicUrl, topics)],
    ['/topics/:id', renderTopicPage(topics.get(question.topic)!, content, config.publicUrl, topics)],
  ];
}

describe.each(exams)('%s の OGP カード', (exam) => {
  it('4 ビットのパレット PNG として正しく、展開した画素が描画結果と一致する', async () => {
    const { config } = await loadExam(exam);
    const png = renderOgCard(config);
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.byteLength).toBeLessThan(MAX_CARD_BYTES);
    const chunks = readChunks(png);
    expect(chunks.map(({ type }) => type)).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND']);
    const [header, palette, data, end] = chunks.map(({ body }) => body);
    expect(header).toHaveLength(13);
    const view = new DataView(header.buffer, header.byteOffset, 13);
    expect([view.getUint32(0), view.getUint32(4)]).toEqual([1200, 630]);
    // ビット深度 4・カラータイプ 3（パレット）・圧縮 0・フィルター方式 0・インターレースなし
    expect([...header.subarray(8)]).toEqual([4, 3, 0, 0, 0]);
    expect(palette.length % 3).toBe(0);
    expect(palette.length / 3).toBeLessThanOrEqual(16);
    expect(end).toHaveLength(0);

    const stride = 1200 / 2 + 1;
    const raw = inflateSync(data, { maxOutputLength: stride * 630 });
    expect(raw).toHaveLength(stride * 630);
    const decoded = new Uint8Array(1200 * 630 * 3);
    let maxIndex = 0;
    for (let y = 0; y < 630; y++) {
      expect(raw[y * stride]).toBe(0);
      for (let x = 0; x < 1200; x++) {
        const byte = raw[y * stride + 1 + (x >> 1)];
        const index = x & 1 ? byte & 15 : byte >> 4;
        maxIndex = Math.max(maxIndex, index);
        decoded.set(palette.subarray(index * 3, index * 3 + 3), (y * 1200 + x) * 3);
      }
    }
    expect(maxIndex).toBe(palette.length / 3 - 1);
    expect(Buffer.from(decoded).equals(Buffer.from(rasterizeOgCard(config).data))).toBe(true);
  });
  it('同じ環境では同じバイト列になり、themeColor の変更が画素に出る', async () => {
    const { config } = await loadExam(exam);
    expect(renderOgCard(config)).toEqual(renderOgCard(config));
    const changed = rasterizeOgCard({ ...config, themeColor: '#123456' });
    expect([...changed.data.subarray(0, 3)]).not.toEqual([...rasterizeOgCard(config).data.subarray(0, 3)]);
  });
  it('色面にはアイコンと同じ略号だけを描き、団体名は小さな否定文の中にだけ書く', async () => {
    const { config } = await loadExam(exam);
    const { texts } = rasterizeOgCard(config);
    const hero = { fe: 'FE', ap: 'AP', jstqb: 'FL' }[exam];
    expect(texts.filter(({ left }) => left < 412).map(({ text }) => text)).toEqual([hero]);
    expect(renderIconSvg(config)).toContain(`>${hero}</text>`);

    const isMark = ({ text }: { text: string }): boolean => /IPA|STQB|ASTER/.test(text);
    const marks = texts.filter(isMark);
    // 否定文は最後に続けて描く。ほかの場所に団体名があれば、この比較が失敗する。
    expect(marks).toEqual(texts.slice(texts.findIndex(isMark)));
    expect(marks.map(({ text }) => text).join(' ')).toBe(
      `NOT AFFILIATED WITH ${exam === 'jstqb' ? 'ISTQB, JSTQB OR ASTER' : 'IPA'}`,
    );
    const smallest = Math.min(...texts.map(({ scale }) => scale));
    for (const { scale } of marks) expect(scale).toBe(smallest);

    const all = texts.map(({ text }) => text).join('\n');
    expect(all).toContain('INDEPENDENT STUDY PROJECT');
    expect(all).not.toMatch(/OFFICIAL|CERTIFIED|ACCREDITED|AUTHORIZED|ENDORSED|APPROVED/);
    for (const word of FORBIDDEN_LEGAL_WORDS) expect(ogImageAlt(config)).not.toContain(word);
  });
  it('描いた文字はすべて背景とのコントラスト比が 4.5 以上になる', async () => {
    const { texts } = rasterizeOgCard((await loadExam(exam)).config);
    expect(texts.length).toBeGreaterThanOrEqual(9);
    for (const { text, color, background } of texts)
      expect(contrast(color, background), text).toBeGreaterThanOrEqual(4.5);
  });
  it('トップ・ガイド・問題・分野のページが同じ画像情報を出し、404 は出さない', async () => {
    const { config } = await loadExam(exam);
    for (const [path, html] of await renderPages(exam))
      expect(metaTags(html), path).toMatchObject({
        'og:image': `${config.publicUrl}${OG_IMAGE.path}`,
        'og:image:type': 'image/png',
        'og:image:width': '1200',
        'og:image:height': '630',
        'og:image:alt': ogImageAlt(config),
        'twitter:card': 'summary_large_image',
        'twitter:image': `${config.publicUrl}${OG_IMAGE.path}`,
        'twitter:image:alt': ogImageAlt(config),
      });
    for (const [path, html] of await renderPages(exam, { ogTitle: '"><script>&' })) {
      const tags = metaTags(html);
      for (const key of ['og:image:alt', 'twitter:image:alt'])
        expect(tags[key], `${path} ${key}`).toBe('&quot;&gt;&lt;script&gt;&amp;の紹介画像');
    }
    expect(renderNotFoundHtml(config)).not.toMatch(/og:|twitter:|rel="canonical"/);
  });
  it('Worker に画像だけを 1 回埋め込み、アイコンと同じ規則で配信する', async () => {
    const content = await loadExam(exam);
    const { code } = await buildWorker(content, await loadAssets());
    const png = Buffer.from(renderOgCard(content.config));
    const source = new TextDecoder().decode(code);
    expect(source.split(png.toString('base64'))).toHaveLength(2);
    expect(source).not.toMatch(/node:zlib|deflateSync|NOT AFFILIATED|hikokih/);

    const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
    const worker = (await import(/* @vite-ignore */ url)) as { default: { fetch: Fetch } };
    const call = (path: string, init?: RequestInit, origin = content.config.publicUrl): Promise<Response> =>
      worker.default.fetch(new Request(`${origin}${path}`, init), { DB: {} as D1Database, TOKEN_SHA256: '' });
    // 2 回目も同じ内容を返す（復号済みの配列を使い回すため）。
    for (let count = 0; count < 2; count++) {
      const response = await call(OG_IMAGE.path);
      expect([response.status, response.headers.get('Content-Type')]).toEqual([200, 'image/png']);
      expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
    }
    // 種類と ETag を除き、状態コードとすべてのヘッダーが /icon.svg と一致する。
    const outcome = async (path: string, init?: RequestInit, origin?: string) => {
      const response = await call(path, init, origin);
      const headers = Object.fromEntries(response.headers);
      if (response.status < 400) delete headers['content-type'];
      delete headers.etag;
      return {
        status: response.status,
        headers: { ...headers, location: headers.location?.replace(path, '') },
      };
    };
    const http = content.config.publicUrl.replace('https:', 'http:');
    const cases: [number, RequestInit?, string?][] = [
      [200],
      [200, { method: 'HEAD' }],
      [304, { headers: { 'If-None-Match': '*' } }],
      [405, { method: 'POST' }],
      [405, { method: 'OPTIONS' }],
      [301, undefined, http],
      [200, undefined, 'http://127.0.0.1:8781'],
    ];
    for (const [status, init, origin] of cases) {
      const actual = await outcome(OG_IMAGE.path, init, origin);
      expect(actual.status).toBe(status);
      expect(actual).toEqual(await outcome('/icon.svg', init, origin));
    }
  });
});

it.each([undefined, ''])('画像の定義が %j なら、空の画像を返さず 404 にする', async (base64) => {
  const { config, syllabus } = await loadExam('fe');
  vi.resetModules();
  vi.stubGlobal('__EXAM__', 'fe');
  vi.stubGlobal('__CONTENT__', { exam: config, syllabus, questions: [] });
  vi.stubGlobal('__OG_CARD_BASE64__', base64);
  const { handleRequest } = await import('../src/worker/index');
  const request = new Request(`${config.publicUrl}${OG_IMAGE.path}`);
  const response = await handleRequest(request, { DB: {} as D1Database, TOKEN_SHA256: '' });
  expect(response.status).toBe(404);
  vi.unstubAllGlobals();
});
it('3 試験の画像は互いに異なる', async () => {
  const cards = await Promise.all(
    exams.map(async (exam) => Buffer.from(renderOgCard((await loadExam(exam)).config)).toString('base64')),
  );
  expect(new Set(cards).size).toBe(3);
});
describe('合格プランナーのカード', () => {
  it('見出しを 2 行に分けて右端の余白を守り、略号と団体名の規則を保つ', async () => {
    const { config } = await loadExam('ap');
    const { width, height, texts } = rasterizePlanOgCard(config);
    expect([width, height]).toEqual([1200, 630]);
    expect(texts.map(({ text }) => text)).toEqual([
      'AP',
      '2027 FEB - MAR',
      'FINAL AP',
      'STUDY PLANNER',
      'NO SIGNUP',
      'DAILY 10-Q',
      'WEAK FOCUS',
      'INDEPENDENT STUDY PROJECT',
      'NOT AFFILIATED WITH IPA',
    ]);
    for (const { text, left, scale } of texts)
      expect(left + textWidth(text, scale), text).toBeLessThanOrEqual(1200 - 60);
    // 見出しは色面の略号に次ぐ大きさ、団体名は最も小さな否定文にだけ使う。
    expect(texts.filter(({ scale }) => scale === 8).map(({ text }) => text)).toEqual([
      'FINAL AP',
      'STUDY PLANNER',
    ]);
    expect(texts.filter(({ text }) => text.includes('IPA')).map(({ scale }) => scale)).toEqual([3]);
    for (const { text, color, background } of texts)
      expect(contrast(color, background), text).toBeGreaterThanOrEqual(4.5);
  });
  it('PNG として正しく、10 KB 未満で、既存のカードとは別の画像になる', async () => {
    const { config } = await loadExam('ap');
    const png = renderPlanOgCard(config);
    expect(png.byteLength).toBeLessThan(MAX_CARD_BYTES);
    expect(readChunks(png).map(({ type }) => type)).toEqual(['IHDR', 'PLTE', 'IDAT', 'IEND']);
    expect(png).toEqual(renderPlanOgCard(config));
    expect(Buffer.from(png).equals(Buffer.from(renderOgCard(config)))).toBe(false);
  });
});
it('描けない文字列と多すぎる色を、壊れた画像にせずエラーにする', () => {
  expect([textWidth('', 1), textWidth('FL', 2)]).toEqual([0, 22]);
  const canvas = createCanvas(40, 10);
  for (const text of ['', ' ', 'A  B', ' A', 'A '])
    expect(() => drawText(canvas, text, 0, 0, 1, [0, 0, 0]), `「${text}」`).toThrow('空白');
  expect(() => drawText(canvas, 'é', 0, 0, 1, [0, 0, 0])).toThrow('字形のない文字です: é');
  expect(() => drawText(canvas, 'A', 38, 0, 1, [0, 0, 0])).toThrow('範囲外');
  for (let x = 0; x < 15; x++) canvas.data[x * 3] = x + 1;
  expect(readChunks(encodePng(canvas))[1].body).toHaveLength(16 * 3);
  canvas.data[15 * 3] = 16;
  expect(() => encodePng(canvas)).toThrow('16 色');
});
it('英大文字と数字の字形がすべてそろい、互いに異なる', () => {
  for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') expect(GLYPHS, char).toHaveProperty(char);
  for (const [char, rows] of Object.entries(GLYPHS)) expect(rows, char).toMatch(/^[0-9a-v]{7}$/);
  expect(new Set(Object.values(GLYPHS)).size).toBe(Object.keys(GLYPHS).length);
});
