import { crc32, deflateSync } from 'node:zlib';
import { OG_IMAGE } from '../src/shared/seo';
import type { ExamConfig, ExamId } from '../src/shared/types';

// ビルド時だけ動く OGP カードの生成器。Worker から import しない（node:zlib と字形を同梱しないため）。
type Rgb = readonly [number, number, number];
/** 実際に描いた文字列。商標・語句・コントラストを、描画結果そのものから検査するために残す */
type DrawnText = { text: string; left: number; scale: number; color: Rgb; background: Rgb };
type Canvas = { width: number; height: number; data: Uint8Array; texts: DrawnText[] };

/**
 * 画像に描く英字。実施団体との関係を誤認させる語は使わない。
 * hero は色面に大きく描くため、/icon.svg と同じ略号だけにする。登録商標は independence にだけ書く。
 */
const OG_CARD_COPY: Record<ExamId, { hero: string; subject: string[]; independence: string[] }> = {
  fe: {
    hero: 'FE',
    subject: ['FUNDAMENTAL INFORMATION', 'TECHNOLOGY ENGINEER EXAM'],
    independence: ['INDEPENDENT STUDY PROJECT', 'NOT AFFILIATED WITH IPA'],
  },
  ap: {
    hero: 'AP',
    subject: ['APPLIED INFORMATION', 'TECHNOLOGY ENGINEER EXAM'],
    independence: ['INDEPENDENT STUDY PROJECT', 'NOT AFFILIATED WITH IPA'],
  },
  jstqb: {
    hero: 'FL',
    subject: ['SOFTWARE TESTING', 'FOUNDATION LEVEL V4.0'],
    independence: ['INDEPENDENT STUDY PROJECT', 'NOT AFFILIATED WITH ISTQB,', 'JSTQB OR ASTER'],
  },
};
const OG_CARD_BADGES = ['ORIGINAL QUESTIONS', 'SPACED REVIEW', 'MOCK EXAMS'];
const PLAN_CARD_BADGES = ['NO SIGNUP', 'DAILY 10-Q', 'WEAK FOCUS'];

/** 1 文字を 5×7 の格子で表す。1 行 5 ビットを 32 進数の 1 文字で書く */
export const GLYPHS: Record<string, string> = {
  ' ': '0000000',
  ',': '0000c48',
  '-': '000e000',
  '.': '0000066',
  '/': '11248gg',
  '0': 'ehjlphe',
  '1': '4c4444e',
  '2': 'eh1248v',
  '3': 'eh161he',
  '4': '26aiv22',
  '5': 'vgu11he',
  '6': '68guhhe',
  '7': 'v124888',
  '8': 'ehhehhe',
  '9': 'ehhf12c',
  A: 'ehhvhhh',
  B: 'uhhuhhu',
  C: 'ehggghe',
  D: 'uhhhhhu',
  E: 'vgguggv',
  F: 'vgguggg',
  G: 'ehgnhhf',
  H: 'hhhvhhh',
  I: 'e44444e',
  J: '72222ic',
  K: 'hikokih',
  L: 'ggggggv',
  M: 'hrllhhh',
  N: 'hhpljhh',
  O: 'ehhhhhe',
  P: 'uhhuggg',
  Q: 'ehhhlid',
  R: 'uhhukih',
  S: 'fgge11u',
  T: 'v444444',
  U: 'hhhhhhe',
  V: 'hhhhha4',
  W: 'hhhllla',
  X: 'hha4ahh',
  Y: 'hhha444',
  Z: 'v1248gv',
};
const COLUMNS = 5;
const ROWS = 7;

const INK: Rgb = [17, 24, 39];
const MUTED: Rgb = [75, 85, 99];
const PAPER: Rgb = [255, 255, 255];

const parseHex = (hex: string): Rgb => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) throw new Error(`OGP カード: themeColor の形式が不正です: ${hex}`);
  return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
};
/** 整数だけで混色し、実行環境による丸めの差をなくす */
const mix = (from: Rgb, to: Rgb, percent: number): Rgb =>
  [0, 1, 2].map((i) =>
    Math.floor((from[i] * (100 - percent) + to[i] * percent + 50) / 100),
  ) as unknown as Rgb;

function setPixel({ width, height, data }: Canvas, x: number, y: number, color: Rgb, half = false): void {
  if (x < 0 || y < 0 || x >= width || y >= height)
    throw new Error(`OGP カード: 描画が範囲外です (${x}, ${y})`);
  const offset = (y * width + x) * 3;
  for (let i = 0; i < 3; i++) data[offset + i] = half ? (data[offset + i] + color[i] + 1) >> 1 : color[i];
}
function fillRect(canvas: Canvas, x: number, y: number, width: number, height: number, color: Rgb): void {
  for (let row = y; row < y + height; row++)
    for (let column = x; column < x + width; column++) setPixel(canvas, column, row, color);
}
export const textWidth = (text: string, scale: number): number =>
  Math.max(0, text.length * (COLUMNS + 1) - 1) * scale;

/** 斜めに接する 2 マスの隙間を直角三角形で埋め、斜線の階段状の段差をなくす */
export function drawText(
  canvas: Canvas,
  text: string,
  left: number,
  top: number,
  scale: number,
  color: Rgb,
): void {
  if (!/^\S+(?: \S+)*$/.test(text))
    throw new Error(`OGP カード: 空の文字列や余分な空白は描けません: 「${text}」`);
  const start = (top * canvas.width + left) * 3;
  const [red, green, blue] = canvas.data.subarray(start, start + 3);
  canvas.texts.push({ text, left, scale, color, background: [red, green, blue] });
  Array.from(text).forEach((char, index) => {
    const rows = GLYPHS[char];
    if (!rows) throw new Error(`OGP カード: 字形のない文字です: ${char}`);
    const on = (x: number, y: number): boolean =>
      x >= 0 && x < COLUMNS && y >= 0 && y < ROWS && ((parseInt(rows[y], 32) >> (COLUMNS - 1 - x)) & 1) === 1;
    const originX = left + index * (COLUMNS + 1) * scale;
    for (let y = 0; y < ROWS; y++)
      for (let x = 0; x < COLUMNS; x++) {
        const cellX = originX + x * scale;
        const cellY = top + y * scale;
        if (on(x, y)) {
          fillRect(canvas, cellX, cellY, scale, scale, color);
          continue;
        }
        for (const dx of [-1, 1])
          for (const dy of [-1, 1]) {
            if (!on(x + dx, y) || !on(x, y + dy) || on(x + dx, y + dy)) continue;
            for (let v = 0; v < scale; v++)
              for (let u = 0; u + v < scale; u++)
                setPixel(
                  canvas,
                  dx < 0 ? cellX + u : cellX + scale - 1 - u,
                  dy < 0 ? cellY + v : cellY + scale - 1 - v,
                  color,
                  u + v === scale - 1,
                );
          }
      }
  });
}

export const createCanvas = (width: number, height: number): Canvas => ({
  width,
  height,
  data: new Uint8Array(width * height * 3),
  texts: [],
});
const LEFT = 468;
/** どのカードにも共通する、左の色面と略号 */
function drawFrame(exam: ExamConfig): { canvas: Canvas; theme: Rgb; panel: Rgb } {
  const { width, height } = OG_IMAGE;
  const canvas = createCanvas(width, height);
  const theme = parseHex(exam.themeColor);
  const copy = OG_CARD_COPY[exam.exam];
  const panel = mix(theme, INK, 25);
  const panelWidth = 400;
  fillRect(canvas, 0, 0, width, height, PAPER);
  fillRect(canvas, 0, 0, panelWidth, height, panel);
  fillRect(canvas, panelWidth, 0, 12, height, mix(theme, PAPER, 45));

  const heroScale = Math.floor(304 / textWidth(copy.hero, 1));
  drawText(
    canvas,
    copy.hero,
    Math.floor((panelWidth - textWidth(copy.hero, heroScale)) / 2),
    Math.floor((height - ROWS * heroScale) / 2),
    heroScale,
    PAPER,
  );
  return { canvas, theme, panel };
}
function drawBadges(canvas: Canvas, badges: readonly string[], top: number, theme: Rgb, panel: Rgb): void {
  let badgeX = LEFT;
  let badgeY = top;
  for (const badge of badges) {
    const badgeWidth = textWidth(badge, 3) + 40;
    if (badgeX + badgeWidth > canvas.width - 60) {
      badgeX = LEFT;
      badgeY += 64;
    }
    fillRect(canvas, badgeX, badgeY, badgeWidth, 49, mix(theme, PAPER, 88));
    drawText(canvas, badge, badgeX + 20, badgeY + 14, 3, panel);
    badgeX += badgeWidth + 16;
  }
}
const drawIndependence = (canvas: Canvas, exam: ExamId): void =>
  OG_CARD_COPY[exam].independence.forEach((line, index) =>
    drawText(canvas, line, LEFT, 462 + index * 34, 3, MUTED),
  );
/** 画素を直接描く。同じ設定なら、どの環境でも同じ RGB になる */
export function rasterizeOgCard(exam: ExamConfig): Canvas {
  const { canvas, theme, panel } = drawFrame(exam);
  OG_CARD_COPY[exam.exam].subject.forEach((line, index) =>
    drawText(canvas, line, LEFT, 84 + index * 50, 4, INK),
  );
  drawText(canvas, 'FREE PRACTICE', LEFT, 210, 8, panel);
  drawBadges(canvas, OG_CARD_BADGES, 312, theme, panel);
  drawIndependence(canvas, exam.exam);
  return canvas;
}
/** 合格プランナー（/plan）のカード。見出しは右端を越えないよう 2 行に分ける */
export function rasterizePlanOgCard(exam: ExamConfig): Canvas {
  const { canvas, theme, panel } = drawFrame(exam);
  drawText(canvas, '2027 FEB - MAR', LEFT, 76, 4, INK);
  drawText(canvas, 'FINAL AP', LEFT, 132, 8, panel);
  drawText(canvas, 'STUDY PLANNER', LEFT, 204, 8, panel);
  drawBadges(canvas, PLAN_CARD_BADGES, 296, theme, panel);
  drawIndependence(canvas, exam.exam);
  return canvas;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  view.setUint32(body.length + 8, crc32(out.subarray(4, body.length + 8)));
  return out;
}
/** 4 ビットのパレット PNG（無劣化・フィルターなし）。圧縮後のバイト列は zlib の版で変わりうる */
export function encodePng({ width, height, data }: Canvas): Uint8Array {
  const stride = Math.ceil(width / 2) + 1;
  const raw = new Uint8Array(stride * height);
  const palette = new Map<number, number>();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      const color = (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
      let index = palette.get(color);
      if (index === undefined) {
        index = palette.size;
        if (index === 16) throw new Error('OGP カード: 色数が 4 ビットのパレット（16 色）を超えました');
        palette.set(color, index);
      }
      raw[y * stride + 1 + (x >> 1)] |= x & 1 ? index : index << 4;
    }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([4, 3, 0, 0, 0], 8);
  const parts = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', header),
    chunk('PLTE', Uint8Array.from([...palette.keys()].flatMap((color) => [color >> 16, color >> 8, color]))),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
export const renderOgCard = (exam: ExamConfig): Uint8Array => encodePng(rasterizeOgCard(exam));
export const renderPlanOgCard = (exam: ExamConfig): Uint8Array => encodePng(rasterizePlanOgCard(exam));
