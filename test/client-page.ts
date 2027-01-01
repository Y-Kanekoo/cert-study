import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import type { ExamConfig, Progress, Question, Syllabus } from '../src/shared/types';

const read = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

type Listener = (event: { preventDefault(): void; target: FakeElement; currentTarget: FakeElement }) => void;
type FakeElement = {
  dataset: Record<string, string>;
  value: string;
  checked: boolean;
  disabled: boolean;
  files: { size: number; text(): Promise<string> }[];
  addEventListener(type: string, listener: Listener): void;
  setAttribute(name: string, value: string): void;
  insertAdjacentHTML(position: string, html: string): void;
  remove(): void;
  click(): void;
};

/** src/client/app.ts を 1 つのタブとして動かす。描画した HTML 文字列を DOM の代わりにする */
export class ClientPage {
  html = '';
  renders = 0;
  storage = new Map<string, string>();
  /** localStorage への書き込みの記録。例外を投げると保存の失敗を再現できる */
  onSetItem: (key: string, value: string) => void = () => undefined;
  confirm = vi.fn<(message: string) => boolean>(() => true);
  alert = vi.fn<(message: string) => void>();
  requests: { path: string; method: string; body: unknown }[] = [];
  respond: (path: string, method: string, body: unknown) => Response | Promise<Response> = (path) => {
    throw new Error(`想定外の通信: ${path}`);
  };
  form: Record<string, string> = {};
  downloads: Blob[] = [];
  /** index.html の data-guide 属性 */
  guide: string | undefined;
  private hash: string;
  private elements = new Map<string, FakeElement>();
  private listeners = new Map<string, Listener[]>();
  private windowListeners = new Map<string, () => void>();

  constructor(
    hash: string,
    readonly questions: Question[] = read<Question[]>('test/fixtures/fe.json'),
  ) {
    this.hash = hash;
  }

  async load(): Promise<this> {
    vi.resetModules();
    const root = this.guide === undefined ? {} : { dataset: { guide: this.guide } };
    Object.defineProperties(root, {
      innerHTML: {
        get: () => this.html,
        set: (value: string) => {
          this.html = value;
          this.renders++;
          this.elements.clear();
          this.listeners.clear();
        },
      },
      textContent: {
        set: (value: string) => {
          throw new Error(value);
        },
      },
    });
    vi.stubGlobal('document', {
      getElementById: () => root,
      createElement: () => ({ click: () => undefined }),
      querySelector: (selector: string) => this.find(selector),
      querySelectorAll: (selector: string) =>
        [...this.html.matchAll(new RegExp(`${selector.slice(1, -1)}="([^"]*)"`, 'g'))].map((match) =>
          this.find(`[${selector.slice(1, -1)}="${match[1]}"]`)!,
        ),
    });
    vi.stubGlobal(
      'location',
      Object.defineProperty({ search: '', pathname: '/' }, 'hash', {
        get: () => this.hash,
        set: (value: string) => (this.hash = value.startsWith('#') ? value : `#${value}`),
      }),
    );
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: () => void) => this.windowListeners.set(type, listener),
    });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => this.storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        this.onSetItem(key, value);
        this.storage.set(key, value);
      },
      removeItem: (key: string) => this.storage.delete(key),
    });
    vi.stubGlobal('confirm', this.confirm);
    vi.stubGlobal('alert', this.alert);
    vi.stubGlobal('setInterval', () => 1);
    vi.stubGlobal('clearInterval', () => undefined);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(
      (blob) => `blob:${this.downloads.push(blob as Blob)}`,
    );
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal('FormData', this.formData());
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      if (path === '/api/content')
        return Response.json({
          exam: read<ExamConfig>('content/fe/exam.json'),
          syllabus: read<Syllabus>('content/fe/syllabus.json'),
          questions: this.questions,
        });
      const method = init.method ?? 'GET';
      const body: unknown = init.body === undefined ? undefined : JSON.parse(String(init.body));
      this.requests.push({ path, method, body });
      return this.respond(path, method, body);
    });
    await import('../src/client/app');
    await vi.waitFor(() => {
      if (!this.windowListeners.has('hashchange')) throw new Error('起動していません');
    });
    return this;
  }
  private formData() {
    const values = (): Record<string, string> => this.form;
    return class {
      get(name: string): string | null {
        return values()[name] ?? null;
      }
      has(name: string): boolean {
        return name in values();
      }
    };
  }
  /** 対応するセレクタは #id・[属性="値"]・.banner・main だけ */
  private find(selector: string): FakeElement | null {
    const cached = this.elements.get(selector);
    if (cached) return cached;
    const marker = selector.startsWith('#') ? `id="${selector.slice(1)}"` : selector.slice(1, -1);
    const pattern =
      selector === '.banner'
        ? /<div class="banner [^>]*>[^<]*<\/div>/
        : selector === 'main'
          ? /<main>/
          : new RegExp(`<[a-z]+ [^>]*${marker}[^>]*>`);
    const tag = (): string => pattern.exec(this.html)?.[0] ?? '';
    if (!tag()) return null;
    const replace = (next: string): void => {
      this.html = this.html.replace(tag(), () => next);
    };
    const attribute = (name: string): RegExp => new RegExp(` ${name}="([^"]*)"`);
    const page = { html: () => tag() };
    const element = {
      dataset: Object.fromEntries(
        [...tag().matchAll(/ data-([a-z]+)="([^"]*)"/g)].map((match) => [match[1], match[2]]),
      ),
      value: attribute('value').exec(tag())?.[1] ?? '',
      checked: false,
      files: [],
      get disabled(): boolean {
        return / disabled(?=[\s>])/.test(page.html());
      },
      set disabled(value: boolean) {
        replace(
          page
            .html()
            .replace(/ disabled(?=[\s>])/, '')
            .replace(/>$/, value ? ' disabled>' : '>'),
        );
      },
      addEventListener: (type: string, listener: Listener) => {
        const key = `${selector} ${type}`;
        this.listeners.set(key, [...(this.listeners.get(key) ?? []), listener]);
      },
      setAttribute: (name: string, value: string) =>
        replace(tag().replace(attribute(name), () => ` ${name}="${value}"`)),
      insertAdjacentHTML: (position: string, html: string) => {
        if (position !== 'beforebegin') throw new Error(`未対応の位置: ${position}`);
        replace(html + tag());
      },
      remove: () => replace(''),
      click: () => this.click(selector),
    } satisfies FakeElement;
    this.elements.set(selector, element);
    return element;
  }
  element(selector: string): FakeElement {
    const element = this.find(selector);
    if (!element) throw new Error(`要素がありません: ${selector}`);
    return element;
  }
  fire(selector: string, type: string): void {
    const target = this.element(selector);
    const listeners = this.listeners.get(`${selector} ${type}`);
    if (!listeners) throw new Error(`${type} を受け取りません: ${selector}`);
    for (const listener of listeners)
      listener({ preventDefault: () => undefined, target, currentTarget: target });
  }
  click(selector: string): void {
    if (this.element(selector).disabled) throw new Error(`無効なボタンです: ${selector}`);
    this.fire(selector, 'click');
  }
  submit(selector: string, values: Record<string, string>): void {
    this.form = values;
    this.fire(selector, 'submit');
  }
  go(hash: string): void {
    this.hash = hash;
    this.windowListeners.get('hashchange')?.();
  }
  /** 別のタブでの保存を再現する */
  storeFromOtherTab(key: string, value: string): void {
    this.storage.set(key, value);
    this.windowListeners.get('storage')?.();
  }
  json<T>(key: string): T | null {
    const raw = this.storage.get(`cert-study:fe:${key}`);
    return raw === undefined ? null : (JSON.parse(raw) as T);
  }
  get progress(): Progress | null {
    return this.json<Progress>('progress');
  }
  get banner(): string {
    return /<div class="banner [^>]*>([^<]*)<\/div>/.exec(this.html)?.[1] ?? '';
  }
}
