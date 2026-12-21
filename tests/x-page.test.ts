import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { createContext, runInContext } from 'node:vm';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import type { BrowserBridge } from '../src/model';
import type { PageAction } from '../src/browser/x-page';
import type { DraftSnapshot } from '../src/browser/x-protocol';
import type { AlbumProps } from '../src/browser/x-album';
import type { DraftRequest, XContent } from '../src/model';
import { saveDraft, type DraftSaveSession } from '../src/browser/x-draft';
import { contentMediaIds, verifyDraft, toXContentState } from '../src/browser/x-protocol';
import { verifyInjectedMedia } from '../src/browser/x-page';
import { serializeContent } from '../src/content/article';

const compiled = (async () => {
  const bundle = await build({ entryPoints: ['src/browser/x-page.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'es2022', minify: false, write: false, external: ['markdown-it'] });
  const module = { exports: {} as { runPage<T>(bridge: BrowserBridge, action: PageAction): Promise<T> } };
  runInContext(bundle.outputFiles[0]!.text, createContext({ module, require: createRequire(import.meta.url) }));
  return module.exports.runPage;
})();

class Element {
  parentElement: Element | null = null;
  children: Element[] = [];
  disabled = false;
  value = '';
  accept = '';
  clicked = 0;
  focused = 0;
  assignments = 0;
  events: Event[] = [];
  onClick?: () => void;
  onEvent?: (event: Event) => void;
  private selectedFiles: File[] = [];
  constructor(readonly tagName: string, readonly attributes: Record<string, string> = {}, readonly textContent = '') {}
  get files(): File[] { return this.selectedFiles; }
  get multiple(): boolean { return 'multiple' in this.attributes; }
  set files(value: File[]) { this.selectedFiles = value; this.assignments++; }
  get isConnected(): boolean { return this.tagName === '#document' || (this.parentElement?.isConnected ?? false); }
  getClientRects(): Array<object> { return this.isConnected ? [{}] : []; }
  get nextElementSibling(): Element | null {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  append(...elements: Element[]): void {
    for (const element of elements) {
      element.remove();
      this.children.push(element);
      element.parentElement = this;
    }
  }
  remove(): void {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  private matches(selector: string): boolean {
    const tag = selector.match(/^[\w-]+/)?.[0];
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    const className = selector.match(/^\.([\w-]+)/)?.[1];
    if (className && !this.attributes.class?.split(/\s+/).includes(className)) return false;
    return [...selector.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)].every(([, name, value]) => name !== undefined && name in this.attributes && (value === undefined || this.attributes[name] === value));
  }
  closest(selector: string): Element | null {
    return selector.split(',').some(part => this.matches(part.trim())) ? this : this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector: string): Element[] {
    const descendants = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
    return descendants.filter(element => selector.split(',').some(alternative => {
      const parts = alternative.trim().split(/\s+/);
      if (!element.matches(parts.pop()!)) return false;
      let ancestor = element.parentElement;
      while (parts.length) {
        ancestor = ancestor?.closest(parts.pop()!) ?? null;
        if (!ancestor) return false;
        ancestor = ancestor.parentElement;
      }
      return true;
    }));
  }
  querySelector(selector: string): Element | null { return this.querySelectorAll(selector)[0] ?? null; }
  click(): void { this.clicked++; this.onClick?.(); }
  focus(): void { this.focused++; }
  dispatchEvent(event: Event): boolean { this.events.push(event); this.onEvent?.(event); return true; }
}

class FileTransfer {
  readonly files: File[] = [];
  readonly items = { add: (file: File) => { this.files.push(file); } };
}

interface PageOptions {
  onSubmit?: (files: File[]) => void;
  menuDelay?: number;
  dialogDelay?: number;
  ignoreFirstClick?: 'menu' | 'dialog';
  selectedFile?: boolean;
  navigateWhileWaiting?: 'menu' | 'dialog';
  disconnectWhileWaiting?: boolean;
  existingDialog?: boolean;
  dialogCloseDelay?: number;
  duplicateInputs?: boolean;
  disabledInput?: boolean;
  editorPlaceholder?: string;
  editorWithoutMarkers?: boolean;
  compactMedia?: boolean;
  gifLabel?: string;
  mediaLabel?: string;
  mediaIcon?: string;
  extraMenuItem?: boolean;
  accept?: string;
  throwOnEvent?: 'input' | 'change';
}

function mediaPage(options: PageOptions = {}) {
  const calls: Array<{ version: number; files: File[] }> = [];
  const bodyInputs: Element[] = [];
  const root = new Element('#document');
  const body = new Element('BODY'); root.append(body);
  const main = options.compactMedia || options.editorPlaceholder || options.editorWithoutMarkers ? new Element('MAIN') : body;
  if (main !== body) body.append(main);
  const toolbar = new Element('DIV', options.compactMedia ? {} : { id: 'toolbar-styling-buttons' });
  const emojiGroup = new Element('DIV'); emojiGroup.append(new Element('BUTTON', { 'data-testid': 'btn-emoji' }));
  const mediaGroup = new Element('DIV');
  const insert = new Element('BUTTON', options.compactMedia ? { 'aria-label': 'Add media' } : {});
  const other = new Element('BUTTON'); mediaGroup.append(insert, other);
  toolbar.append(emojiGroup, mediaGroup);
  const cover = new Element('INPUT', { type: 'file', 'data-testid': 'fileInput' }); cover.accept = 'image/*';
  const editorState = { getCurrentContent: () => ({ getBlockMap: () => ({ toArray: () => [] }) }) };
  const editor = Object.assign(new Element('DIV', {
    contenteditable: 'true', class: options.editorWithoutMarkers ? '' : 'public-DraftEditor-content', 'aria-label': options.editorPlaceholder ?? '',
  }), {
    __reactFiber$fixture: {
      ...(options.editorPlaceholder ? { memoizedProps: { editorState } } : { stateNode: { props: { editorState } } }),
      return: { memoizedProps: { value: { store: { getState: () => ({ entities: { articleEntities: { entities: { '123': { title: '', media_entities: [] } } } } }) } } } },
    },
  });
  if (!options.editorPlaceholder && !options.editorWithoutMarkers) editor.append(new Element('DIV', { 'data-contents': 'true' }));
  main.append(toolbar, cover, editor);
  const existingDialog = options.existingDialog ? new Element('DIV', { role: 'dialog' }) : undefined;
  if (existingDialog) body.append(existingDialog);
  const location = { hostname: 'x.com', pathname: '/compose/articles/edit/123', href: 'https://x.com/compose/articles/edit/123' };
  let now = 0;
  let waitingFor: 'menu' | 'dialog' | undefined;
  let version = 0;
  let mediaClicks = 0;
  const scheduled: Array<{ at: number; callback: () => void }> = [];
  const delays: number[] = [];
  const schedule = (callback: () => void, delay = 0): void => {
    if (delay) scheduled.push({ at: now + delay, callback });
    else callback();
  };
  if (existingDialog && options.dialogCloseDelay !== undefined) schedule(() => existingDialog.remove(), options.dialogCloseDelay);
  const showDialog = (): void => {
    waitingFor = undefined;
    const dialog = new Element('DIV', options.compactMedia ? { 'data-testid': 'sheetDialog' } : { role: 'dialog' });
    const input = new Element('INPUT', options.compactMedia ? { type: 'file' } : { type: 'file', multiple: '' });
    input.accept = options.accept ?? 'image/jpeg, image/png';
    input.disabled = options.disabledInput ?? false;
    if (options.selectedFile) input.files = [new File(['original'], 'original.png')];
    const inputVersion = ++version;
    input.onEvent = event => {
      if (event.type === 'change') {
        calls.push({ version: inputVersion, files: [...input.files] });
        options.onSubmit?.([...input.files]);
        dialog.remove();
      }
      if (event.type === options.throwOnEvent) throw new Error('DOM dispatch failed after the input was assigned');
    };
    dialog.append(input);
    bodyInputs.push(input);
    if (options.duplicateInputs) dialog.append(new Element('INPUT', { type: 'file', multiple: '' }));
    body.append(dialog);
  };
  insert.onClick = () => {
    if (options.ignoreFirstClick === 'menu' && insert.clicked === 1) return;
    waitingFor = 'menu';
    schedule(() => {
      waitingFor = undefined;
      const menu = new Element('DIV', { role: 'menu' });
      const media = new Element('DIV', { role: 'menuitem' }, options.mediaLabel ?? (options.gifLabel || options.compactMedia ? 'Media' : '媒体'));
      if (options.mediaIcon) media.append(new Element('SVG', { 'data-icon': options.mediaIcon }));
      const gif = options.gifLabel
        ? new Element('DIV', { role: 'menuitem', 'aria-label': options.gifLabel })
        : new Element('DIV', { role: 'menuitem' }, 'GIF');
      media.onClick = () => {
        mediaClicks++;
        menu.remove();
        if (options.ignoreFirstClick === 'dialog' && mediaClicks === 1) return;
        waitingFor = 'dialog';
        schedule(showDialog, options.dialogDelay);
      };
      menu.append(...(options.compactMedia ? [gif, media] : [media, gif]));
      if (options.extraMenuItem) menu.append(new Element('DIV', { role: 'menuitem' }, 'Other'));
      body.append(menu);
    }, options.menuDelay);
  };
  const ranges: Array<{ element?: Element; atEnd?: boolean }> = [];
  const selection = { removeAllRanges: () => { ranges.length = 0; }, addRange: (range: { element?: Element; atEnd?: boolean }) => { ranges.push(range); } };
  const document = {
    querySelector: (selector: string) => root.querySelector(selector),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
    getElementById: (id: string) => root.querySelector(`[id="${id}"]`),
    createRange: () => {
      const range = {
        element: undefined as Element | undefined, atEnd: false,
        selectNodeContents: (element: Element) => { range.element = element; },
        collapse: (toStart: boolean) => { range.atEnd = !toStart; },
      };
      return range;
    },
  };
  const context = createContext({
    location, document, crypto: webcrypto, File, atob, Event, MouseEvent: class extends Event {}, DataTransfer: FileTransfer,
    window: { getSelection: () => selection },
    getComputedStyle: (node: Element) => ({ visibility: node.attributes.visibility ?? 'visible' }),
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback: () => void, delay: number) {
      delays.push(delay);
      now += delay;
      if (waitingFor === options.navigateWhileWaiting && waitingFor !== undefined) location.pathname = '/home';
      if (options.disconnectWhileWaiting) editor.remove();
      for (const task of scheduled.filter(task => task.at <= now)) {
        scheduled.splice(scheduled.indexOf(task), 1);
        task.callback();
      }
      callback();
      return 1;
    },
  });
  const bridge: BrowserBridge = {
    // The compiled pageProgram.toString() executes with only browser globals.
    async evaluate<T>(expression: string): Promise<T> { return await runInContext(expression, context) as T; },
    async call() { throw new Error('Unexpected browser tool'); },
    async close() {},
  };
  return {
    bridge, calls, location, editor, cover, toolbar, insert, bodyInputs, ranges,
    reload: () => { runInContext('delete globalThis.__markdownXPublisherMedia', context); },
    delays, elapsed: () => now, mediaClicks: () => mediaClicks,
    closeDialogs: () => { for (const dialog of root.querySelectorAll('[role="dialog"]')) dialog.remove(); },
  };
}

const uploadAction = (uploadId = 'upload-1'): PageAction => ({ kind: 'upload', id: '123', uploadId, asset: { name: 'photo.png', mime: 'image/png', base64: 'AQID' } });

async function assertNotSubmitted(page: ReturnType<typeof mediaPage>, reason: RegExp): Promise<void> {
  const response = await (await compiled)<{ state: string; reason: string }>(page.bridge, uploadAction());
  assert.equal(response.state, 'not-submitted');
  assert.match(response.reason, reason);
}

test('compiled final probe finds a matching draft record on the page before its editor mounts', async () => {
  const page = mediaPage({ compactMedia: true }), run = await compiled;
  const before = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  const body = serializeContent([{ type: 'text', kind: 'unstyled', text: 'Example', links: [], styles: [] }], new Map());
  const saved = { rest_id: '123', lifecycle_state: { lifecycle: 'Draft' }, title: 'My draft', media_entities: [], content_state: body };
  const lookup = { '123': saved, '456': { ...saved, rest_id: '456', title: 'Another article' } };
  Object.assign(page.editor.closest('main')!, {
    __reactFiber$fixture: { return: { memoizedProps: { value: { store: {
      getState: () => ({ entities: { articleEntities: { entities: lookup } } }),
    } } } } },
  });
  page.editor.remove();
  page.reload();
  const probe = () => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', verifySaved: true });
  const ordinary = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.equal(ordinary.saved, null);
  const current = await probe();
  assert.equal(current.content, null);
  assert.equal(verifyDraft(current, '123', 'My draft', body, null, before.documentId), 'record');
  assert.doesNotMatch(JSON.stringify(current), /Another article/);
  saved.lifecycle_state.lifecycle = 'Published';
  assert.equal((await probe()).saved, null);
  saved.lifecycle_state.lifecycle = 'Draft';
  saved.rest_id = '456';
  assert.equal((await probe()).saved, null);
  page.location.pathname = '/compose/articles/edit/456';
  await assert.rejects(probe, /浏览器已离开/);
});

test('compiled upload assigns bytes to the body dialog and never to the always-mounted cover input', async () => {
  const page = mediaPage({ menuDelay: 200, dialogDelay: 300 }), run = await compiled;
  const before = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.ok(before.documentId);
  assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
  assert.equal(page.calls.length, 1);
  const file = page.calls[0]!.files[0]!;
  assert.equal(file.name, 'photo.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]);
  const input = page.bodyInputs[0]!;
  assert.deepEqual(input.events.map(event => [event.type, event.bubbles, event.composed]), [['input', true, true], ['change', true, false]]);
  assert.equal(input.assignments, 1);
  assert.equal(page.cover.assignments, 0);
  assert.deepEqual(page.cover.events, []);
  assert.equal(page.insert.clicked, 1);
  assert.equal(page.mediaClicks(), 1);
  assert.deepEqual(page.delays, [1000, 1000]);
  assert.equal(page.ranges[0]?.element, page.editor);
  assert.equal(page.ranges[0]?.atEnd, true);
  const after = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'upload-1' });
  assert.equal(after.documentId, before.documentId);
  assert.equal(after.upload?.state, 'submitted');
  assert.notEqual((await run<DraftSnapshot>(mediaPage().bridge, { kind: 'read', id: '123' })).documentId, before.documentId);
});

test('an English empty Draft.js editor and an accessible GIF label allow reading, focus and body upload', async () => {
  const page = mediaPage({ editorPlaceholder: 'Start writing', gifLabel: 'Add GIF' });
  const run = await compiled;
  const snapshot = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.ok(snapshot.content);
  assert.ok(snapshot.saved);
  assert.equal(await run(page.bridge, { kind: 'focus', id: '123' }), true);
  assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
  assert.equal(page.calls.length, 1);
  assert.equal(page.cover.assignments, 0);
});

test('an unmarked article editor can use the compact English media menu and body file picker', async () => {
  const page = mediaPage({ editorWithoutMarkers: true, compactMedia: true });
  page.editor.parentElement?.append(new Element('DIV', { contenteditable: 'true', 'aria-label': 'Add a title' }));
  const run = await compiled;
  const snapshot = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.ok(snapshot.content);
  assert.ok(snapshot.saved);
  assert.equal(snapshot.editorProbe?.candidates, 2);
  assert.equal(snapshot.editorProbe?.draftEditors, 1);
  assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
  assert.equal(page.calls.length, 1);
  assert.equal(page.cover.assignments, 0);
});

test('non-English toolbar and media icons are scoped to the active editor and never select the cover', async () => {
  const run = await compiled;
  const page = mediaPage({ compactMedia: true, mediaLabel: 'メディア', gifLabel: 'アニメーション', mediaIcon: 'icon-photo', extraMenuItem: true });
  Object.assign(page.insert.attributes, { 'aria-label': '挿入', 'data-slot': 'xds-menu-trigger', 'aria-haspopup': 'menu' });
  page.insert.append(new Element('SVG', { 'data-icon': 'icon-plus' }));
  const cover = new Element('BUTTON', { 'aria-label': 'Add media' });
  cover.append(new Element('SVG', { 'data-icon': 'icon-photo-plus' }));
  page.toolbar.append(cover);
  const result = await run<{state: string; picker: {method: string; menu: string}}>(page.bridge, uploadAction());
  assert.equal(result.state, 'submitted');
  assert.equal(result.picker.method, 'toolbar-icon');
  assert.equal(result.picker.menu, 'icon');
  assert.equal(cover.clicked, 0);
  assert.equal(page.cover.assignments, 0);
});

test('localized two-item media menus work in both orders and complex unknown menus do not guess', async () => {
  for (const compactMedia of [false, true]) {
    const page = mediaPage({ compactMedia, mediaLabel: 'Médias' });
    assert.equal((await (await compiled)<{state: string}>(page.bridge, uploadAction())).state, 'submitted');
    assert.equal(page.mediaClicks(), 1);
    const more = mediaPage({ compactMedia, mediaLabel: 'Médias', extraMenuItem: true });
    await assertNotSubmitted(more, /菜单/);
    assert.equal(more.mediaClicks(), 0);
  }
});

test('an old toolbar can move its localized trigger and must ignore the cover and unrelated menus', async () => {
  const run = await compiled;
  const page = mediaPage({ mediaLabel: 'Médias' });
  const group = page.insert.parentElement!;
  const cover = group.children[1]!;
  for (const button of [page.insert, cover]) button.attributes['aria-haspopup'] = 'menu';
  cover.append(new Element('SVG', { 'data-icon': 'icon-photo-plus' }));
  page.insert.attributes['aria-label'] = 'Insérer';
  group.append(page.insert);
  assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
  assert.equal(cover.clicked, 0);
  assert.equal(page.calls.length, 1);
  const other = mediaPage({ compactMedia: true });
  other.insert.attributes['aria-controls'] = 'article-media-menu';
  await assertNotSubmitted(other, /菜单/);
  assert.equal(other.mediaClicks() + other.cover.assignments, 0);
});

test('multiple unmarked Draft.js editors never select an arbitrary upload target', async () => {
  const page = mediaPage({ editorWithoutMarkers: true, compactMedia: true });
  const second = Object.assign(new Element('DIV', { contenteditable: 'true' }), { __reactFiber$fixture: page.editor.__reactFiber$fixture });
  page.editor.parentElement?.append(second);
  const snapshot = await (await compiled)<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.equal(snapshot.content, null);
  assert.equal(snapshot.editorProbe?.draftEditors, 2);
  await assertNotSubmitted(page, /编辑器尚未准备好/);
  assert.equal(page.insert.clicked, 0);
});

test('a marked composer cannot override an unmarked article editor when both share the same store', async () => {
  const page = mediaPage({ editorWithoutMarkers: true, compactMedia: true });
  const composer = Object.assign(new Element('DIV', { contenteditable: 'true', 'data-testid': 'composer' }), {
    __reactFiber$fixture: page.editor.__reactFiber$fixture,
  });
  page.editor.parentElement!.append(composer);
  const run = await compiled;
  const snapshot = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.equal(snapshot.content, null);
  await assertNotSubmitted(page, /编辑器尚未准备好/);
  assert.equal(composer.focused, 0);
  assert.equal(page.insert.clicked, 0);
});

test('old hidden sheets never receive the next image while the new picker is mounting', async () => {
  const page = mediaPage({ compactMedia: true, dialogDelay: 300 });
  const stale = ['aria-hidden', 'visibility'].map(name => {
    const oldSheet = new Element('DIV', { 'data-testid': 'sheetDialog', [name]: name === 'visibility' ? 'hidden' : 'true' });
    const input = new Element('INPUT', { type: 'file' });
    input.accept = 'image/*';
    oldSheet.append(input);
    page.editor.parentElement!.append(oldSheet);
    return input;
  });
  const result = await (await compiled)<{ state: string }>(page.bridge, uploadAction());
  assert.ok(stale.every(input => input.assignments === 0));
  assert.equal(result.state, 'submitted');
  assert.equal(page.calls.length, 1);
  assert.equal(page.elapsed(), 1000);
  assert.equal(page.cover.assignments, 0);
});

test('a repeated upload token does not reopen a removed dialog and a new token uses the remounted input', async () => {
  const page = mediaPage(), run = await compiled;
  await run(page.bridge, uploadAction());
  const first = page.bodyInputs[0]!;
  assert.equal(first.isConnected, false);
  await run(page.bridge, uploadAction());
  assert.equal(page.insert.clicked, 1);
  assert.equal(page.calls.length, 1);
  assert.equal(first.assignments, 1);
  await run(page.bridge, uploadAction('upload-2'));
  assert.deepEqual(page.calls.map(call => call.version), [1, 2]);
  assert.notEqual(page.bodyInputs[1], first);
  assert.equal(first.assignments, 1);
  assert.equal(page.bodyInputs[1]?.assignments, 1);
});

test('a dispatch failure is remembered as rejected without retrying the potentially submitted file', async () => {
  const run = await compiled;
  for (const throwOnEvent of ['input', 'change'] as const) {
    const page = mediaPage({ throwOnEvent });
    assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'rejected');
    const snapshot = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'upload-1' });
    assert.equal(snapshot.upload?.state, 'rejected');
    await run(page.bridge, uploadAction());
    assert.equal(page.insert.clicked, 1);
    assert.equal(page.bodyInputs[0]?.assignments, 1);
    assert.equal(page.calls.length, throwOnEvent === 'change' ? 1 : 0);
    assert.equal((await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'unknown' })).upload?.state, 'missing');
  }
});

test('navigation while waiting for either the menu or the body dialog prevents file submission', async () => {
  const run = await compiled;
  for (const stage of ['menu', 'dialog'] as const) {
    const page = mediaPage({ menuDelay: stage === 'menu' ? 500 : 0, dialogDelay: stage === 'dialog' ? 500 : 0, navigateWhileWaiting: stage });
    await assert.rejects(run(page.bridge, uploadAction()), /离开本次草稿/);
    assert.equal(page.calls.length, 0);
    assert.equal(page.cover.assignments, 0);
    assert.ok(page.bodyInputs.every(input => input.assignments === 0));
    assert.equal(page.elapsed(), 1000);
    assert.equal(page.mediaClicks(), stage === 'menu' ? 0 : 1);
  }
  const replaced = mediaPage({ menuDelay: 500, disconnectWhileWaiting: true });
  await assert.rejects(run(replaced.bridge, uploadAction()), /编辑器已重建/);
  assert.equal(replaced.calls.length, 0);
});

test('existing dialogs, ambiguous body inputs and disabled toolbar controls return a definite non-submission', async () => {
  const run = await compiled;
  const existing = mediaPage({ existingDialog: true });
  await assertNotSubmitted(existing, /关闭.*弹窗/);
  assert.equal(existing.insert.clicked, 0);
  const duplicate = mediaPage({ duplicateInputs: true });
  await assertNotSubmitted(duplicate, /入口不唯一/);
  const disabled = mediaPage(); disabled.insert.disabled = true;
  await assertNotSubmitted(disabled, /60 秒.*工具栏尚未就绪/);
  assert.equal(disabled.insert.clicked, 0);
  for (const page of [existing, duplicate, disabled]) {
    assert.equal(page.calls.length, 0);
    assert.equal(page.cover.assignments, 0);
    assert.ok(page.bodyInputs.every(input => input.assignments === 0));
    assert.equal((await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'upload-1' })).upload?.state, 'missing');
  }
});

test('the next image waits for the previous upload sheet to close before opening its picker', async () => {
  const page = mediaPage({ existingDialog: true, dialogCloseDelay: 400, compactMedia: true });
  assert.equal((await (await compiled)<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
  assert.equal(page.elapsed(), 1000);
  assert.equal(page.calls.length, 1);
  assert.equal(page.cover.assignments, 0);
});

test('a slow X sheet gets one shared 60 second window, including the last poll', async () => {
  const run = await compiled;
  const page = mediaPage({ existingDialog: true, dialogCloseDelay: 41_000, menuDelay: 9000, dialogDelay: 10_000 });
  const response = await run<{ state: string; picker: { elapsedMs: number; retries: number } }>(page.bridge, uploadAction());
  assert.equal(response.state, 'submitted');
  assert.equal(response.picker.elapsedMs, 60_000);
  assert.equal(response.picker.retries, 0);
  assert.deepEqual(page.delays, Array(60).fill(1000));
  assert.equal(page.calls.length, 1);
  const slow = mediaPage({ existingDialog: true, dialogCloseDelay: 41_000, menuDelay: 9000, dialogDelay: 10_001 });
  await assertNotSubmitted(slow, /60 秒.*图片选择窗口/);
  assert.equal(slow.elapsed(), 60_000);
  assert.equal(slow.calls.length, 0);
});

test('a missed toolbar or media click is retried once without resending a file', async () => {
  const run = await compiled;
  for (const ignoreFirstClick of ['menu', 'dialog'] as const) {
    const page = mediaPage({ ignoreFirstClick });
    const response = await run<{ state: string; picker: { retries: number } }>(page.bridge, uploadAction());
    assert.equal(response.state, 'submitted');
    assert.equal(response.picker.retries, 1);
    assert.equal(page.elapsed(), 15_000);
    assert.equal(page.insert.clicked, 2);
    await run(page.bridge, uploadAction());
    assert.equal(page.calls.length, 1);
    assert.equal(page.cover.assignments, 0);
  }
});

test('picker timeout identifies the stalled step and a preselected file is never replaced', async () => {
  const run = await compiled;
  const page = mediaPage();
  page.insert.onClick = () => {};
  const result = await run<{ state: string; reason: string; picker: { step: string; retries: number } }>(page.bridge, uploadAction());
  assert.equal(result.state, 'not-submitted');
  assert.match(result.reason, /60 秒.*菜单/);
  assert.equal(result.picker.step, 'menu');
  assert.equal(result.picker.retries, 1);
  assert.equal(page.insert.clicked, 2);
  assert.equal(page.elapsed(), 60_000);
  const selected = mediaPage({ selectedFile: true });
  await assertNotSubmitted(selected, /已有选中的文件/);
  assert.equal(selected.bodyInputs[0]?.files[0]?.name, 'original.png');
  assert.equal(selected.calls.length, 0);
});

test('a disabled body input times out with a virtual clock and unsupported formats are rejected', async () => {
  const run = await compiled;
  const disabled = mediaPage({ disabledInput: true });
  await assertNotSubmitted(disabled, /窗口未准备好/);
  assert.equal(disabled.elapsed(), 60_000);
  assert.equal(disabled.insert.clicked, 1);
  assert.equal(disabled.mediaClicks(), 1);
  const unsupported = mediaPage({ accept: 'image/jpeg' });
  await assertNotSubmitted(unsupported, /不接受此图片格式/);
  for (const page of [disabled, unsupported]) {
    assert.equal(page.calls.length, 0);
    assert.equal(page.bodyInputs[0]?.assignments, 0);
    assert.equal(page.cover.assignments, 0);
  }
  const wildcard = mediaPage({ accept: 'image/*' });
  await run(wildcard.bridge, uploadAction());
  assert.equal(wildcard.calls.length, 1);
});

test('a definitely unsubmitted token can be retried after its blocker is removed and submits only once', async () => {
  const run = await compiled;
  for (const blocker of ['dialog', 'toolbar', 'duplicate', 'disabled', 'format'] as const) {
    const options: PageOptions = {
      existingDialog: blocker === 'dialog', duplicateInputs: blocker === 'duplicate',
      disabledInput: blocker === 'disabled', accept: blocker === 'format' ? 'image/jpeg' : 'image/png',
    };
    const page = mediaPage(options);
    page.insert.disabled = blocker === 'toolbar';
    await assertNotSubmitted(page, /.+/);
    assert.equal(page.calls.length, 0);
    assert.equal((await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'upload-1' })).upload?.state, 'missing');
    page.closeDialogs();
    page.insert.disabled = false;
    options.duplicateInputs = false;
    options.disabledInput = false;
    options.accept = 'image/png';
    assert.equal((await run<{ state: string }>(page.bridge, uploadAction())).state, 'submitted');
    await run(page.bridge, uploadAction());
    assert.equal(page.calls.length, 1);
    assert.equal(page.bodyInputs.reduce((total, input) => total + input.assignments, 0), 1);
    assert.equal(page.cover.assignments, 0);
  }
});

test('wrong pages and absent editors stop uploads before the media toolbar is opened', async () => {
  const run = await compiled;
  const away = mediaPage(); away.location.pathname = '/home';
  await assert.rejects(run(away.bridge, uploadAction()), /离开本次草稿/);
  const missing = mediaPage(); missing.editor.remove();
  await assertNotSubmitted(missing, /编辑器尚未准备好/);
  for (const page of [away, missing]) {
    assert.equal(page.calls.length, 0);
    assert.equal(page.insert.clicked, 0);
  }
  assert.equal((await run<DraftSnapshot>(missing.bridge, { kind: 'read', id: '123', uploadId: 'upload-1' })).upload?.state, 'missing');
});

test('initial focus requires the intended editor and never opens the media toolbar or assigns files', async () => {
  const page = mediaPage(), run = await compiled;
  await run(page.bridge, { kind: 'focus', id: '123' });
  assert.equal(page.editor.focused, 1);
  assert.equal(page.insert.clicked, 0);
  assert.equal(page.bodyInputs.length, 0);
  assert.equal(page.cover.assignments, 0);
  page.location.pathname = '/home';
  await assert.rejects(run(page.bridge, { kind: 'focus', id: '123' }), /离开本次草稿/);
  assert.equal(page.editor.focused, 1);
});

type Live = { type?: string; text?: string; start?: number; listType?: string; embed?: { kind: string; mediaIds: string[] }; children?: Live[] };

function lexicalPage() {
  const page = mediaPage({ editorWithoutMarkers: true, compactMedia: true });
  const main = page.editor.parentElement!;
  const area = new Element('DIV'), title = new Element('TEXTAREA', { 'data-article-part': 'title' });
  const floating = new Element('DIV', { inert: '' });
  const inactive = new Element('INPUT', { type: 'file', multiple: '' });
  const direct = new Element('INPUT', { type: 'file', multiple: '' });
  direct.accept = inactive.accept = 'image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime';
  const submitted: File[] = [];
  direct.onEvent = evt => {
    if (evt.type === 'change') { submitted.push(...direct.files); direct.files = []; }
  };
  main.append(title, area);
  floating.append(page.insert, inactive);
  area.append(page.editor, floating, direct);
  Object.assign(page.editor.attributes, { 'data-article-part': 'body', 'data-lexical-editor': 'true', 'aria-label': '本文' });
  const identity = { __id: 'article', rest_id: '123', lifecycle_state: { lifecycle: 'Draft' } };
  const record = { __id: 'article', content_state: null as XContent | null, title: '', cover_media_results: null as null | { result: { media_id: string } }, media_entities: [] as { media_id: string }[] };
  const props = { articleEntityId: '123', article: { __id: 'article', reader: { __id: 'article' } } };
  let live: Live[] = [{ type: 'paragraph', children: [] }];
  const hook = (data: object) => ({ memoizedState: { snapshot: { data } } });
  const bodyProps = { onInsertMediaFiles() { throw new Error('Do not call internal handlers'); }, contentState: null as XContent | null };
  const editorHook: { contentState?: XContent; title?: string; mediaEntities?: unknown[] } = {};
  Object.assign(page.editor, {
    __lexicalEditor: { getEditorState: () => ({ toJSON: () => ({ root: { children: live } }) }) },
    __reactFiber$fixture: { memoizedProps: bodyProps, return: { memoizedProps: props,
      memoizedState: { ...hook(identity), next: { memoizedState: editorHook, next: hook(record) } },
      return: { memoizedProps: { value: { store: { getState: () => null } } } } } },
  });
  const set = (body: XContent) => {
    record.content_state = bodyProps.contentState = body;
    record.media_entities = [...new Set(contentMediaIds(body))].map(media_id => ({ media_id }));
    live = body.blocks.map(block => {
      if (block.type !== 'atomic') return { type: 'paragraph', children: [{ text: block.text }] };
      const entity = body.entity_map.find(item => item.key === String(block.entity_ranges[0]!.key))!;
      if (entity.value.type !== 'MEDIA') return { type: 'article-embed', embed: { kind: 'markdown', mediaIds: [] } };
      return { type: 'article-embed', embed: { kind: 'media', mediaIds: contentMediaIds({ entity_map: [entity] }) } };
    });
  };
  return { ...page, title, identity, props, record, direct, area, inactive, set, submitted, editorHook, live: () => live };
}

test('Lexical targets just the body file input, even when a cover and an inactive file input exist', async () => {
  const page = lexicalPage(), run = await compiled;
  const empty = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.equal(empty.editorKind, 'lexical');
  assert.equal(empty.saved?.media.length, 0);
  assert.equal(empty.batchSupported, false);
  assert.equal((empty.content as XContent).blocks[0]?.text, '');
  const result = await run<{state: string; picker: {method: string}}>(page.bridge, uploadAction());
  assert.equal(result.state, 'submitted');
  assert.equal(result.picker.method, 'body-input');
  await run(page.bridge, uploadAction());
  assert.deepEqual(page.submitted.map(file => file.name), ['photo.png']);
  assert.equal(page.inactive.assignments + page.cover.assignments + page.insert.clicked, 0);
  assert.equal(page.ranges.length, 0);
  assert.equal((await run<{state: string}>(page.bridge, groupAction(2))).state, 'not-submitted');
});

test('Lexical rejects mismatched drafts, ambiguity, an unready body and files already selected', async () => {
  const run = await compiled;
  for (const change of ['other', 'published', 'duplicate', 'disabled', 'preselected', 'loading', 'missing'] as const) {
    const page = lexicalPage();
    if (change === 'other') page.identity.rest_id = '456';
    if (change === 'published') page.identity.lifecycle_state.lifecycle = 'Published';
    if (change === 'duplicate') {
      const second = new Element('INPUT', { type: 'file', multiple: '' });
      second.accept = page.direct.accept;
      page.area.append(second);
    }
    if (change === 'disabled') page.direct.disabled = true;
    if (change === 'preselected') page.direct.files = [new File(['first'], 'first.png')];
    if (change === 'loading') page.record.__id = 'different-record';
    if (change === 'missing') page.direct.remove();
    if (change === 'other' || change === 'published') await assert.rejects(run(page.bridge, uploadAction()), /本次要保存的草稿/);
    else await assertNotSubmitted(page, /不唯一|未准备好|选中的文件/);
    assert.equal(page.submitted.length + page.inactive.assignments + page.cover.assignments + page.insert.clicked, 0);
  }
});

test('Lexical reads saved IDs and categories and blocks mismatched visible content, binding or cover', async () => {
  const page = lexicalPage(), run = await compiled;
  const asset = { id: '111', source: 'file', localId: '', category: 'DraftTweetImage', serverOnly: true };
  const content = serializeContent([
    { type: 'text', text: '📋 粗体', kind: 'unstyled', links: [], styles: [{ style: 'Bold', offset: 3, length: 2 }] },
    { type: 'image', source: asset.source, alt: '' },
  ], new Map([[asset.source, asset]]));
  page.set(toXContentState(content));
  page.title.value = page.record.title = 'Sample';
  page.record.cover_media_results = { result: { media_id: '222' } };
  const view = () => run<DraftSnapshot>(page.bridge, {kind: 'read', id: '123', verifySaved: true});
  const verified = await view();
  assert.equal(verifyDraft(verified, '123', 'Sample', content, '222'), 'editor');
  assert.equal(verifyInjectedMedia(verified, [asset]).get('file')?.id, '111');
  assert.throws(() => verifyInjectedMedia(verified, [{ ...asset, id: '333' }]), /无法唯一对应/);
  assert.throws(() => verifyDraft(verified, '123', 'Sample', content, '111'), /封面/);
  page.record.media_entities = [];
  const unbound = await view();
  assert.throws(() => verifyInjectedMedia(unbound, [asset]), /绑定/);
  page.live()[1]!.embed!.mediaIds = ['333'];
  assert.equal((await view()).content, null);
  page.set(toXContentState(content));
  page.live()[0]!.children![0]!.text = 'changed';
  assert.equal((await view()).content, null);
});

test('Lexical verifies an image-only cover fragment against just the current article cover', async () => {
  const page = lexicalPage(), run = await compiled;
  page.set(serializeContent([{ type: 'text', text: 'Body', kind: 'unstyled', styles: [], links: [] }], new Map()));
  const read = () => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', verifySaved: true });
  const id = '2012345678912345678';
  const bytes = Buffer.alloc(11);
  bytes.writeBigUInt64BE(BigInt(id));
  const path = '/media/' + bytes.toString('base64url');
  Object.assign(page.record, { cover_media_results: { result: { __typename: 'ApiMedia', media_info: { __typename: 'ApiImage' } } } });
  const cover = new Element('DIV', { 'data-article-part': 'cover' });
  const img = Object.assign(new Element('IMG'), { complete: true, naturalWidth: 1200, currentSrc: 'https://pbs.twimg.com' + path + '.jpg' });
  page.area.append(img);
  assert.match((await read()).readIssue!, /封面/);
  page.area.append(cover);
  cover.append(img);
  assert.equal((await read()).saved?.cover, id);
  img.currentSrc = 'https://pbs.twimg.com' + path + '?format=jpg&name=large';
  assert.equal((await read()).saved?.cover, id);
  const verified = await read();
  assert.throws(() => verifyDraft(verified, '123', '', serializeContent([], new Map()), '1'), /封面/);
  img.complete = false;
  assert.equal((await read()).saved, null);
  img.complete = true;
  img.currentSrc = 'https://other.example' + path + '.jpg';
  assert.equal((await read()).saved, null);
  img.currentSrc = 'https://pbs.twimg.com' + path + '.jpg';
  cover.append(new Element('IMG'));
  assert.equal((await read()).saved, null);
});

test('Lexical checks the visible text position of each image, not only its order among photos', async () => {
  const page = lexicalPage(), run = await compiled;
  const asset = { id: '111', localId: '', category: 'DraftTweetImage', serverOnly: true };
  page.set(serializeContent([
    { type: 'image', source: 'file', alt: '' },
    { type: 'text', text: 'Paragraph', kind: 'unstyled', links: [], styles: [] },
  ], new Map([['file', asset]])));
  page.live().reverse();
  const view = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', verifySaved: true });
  assert.match(view.readIssue!, /图片位置/);
  assert.equal(view.content, null);
});

test('cross-editor media binding ignores shuffled entity and storage order but rejects ambiguity and incomplete binding', () => {
  const uploaded = ['first', 'second', 'cover'].map((source, i) => ({
    source, id: String(100 + i), localId: '', category: 'DraftTweetImage', serverOnly: true,
  }));
  const content = serializeContent(uploaded.map(({source}) => ({type:'image', source, alt:''})), new Map(uploaded.map(item => [item.source,item])));
  content.entity_map.reverse();
  const view: DraftSnapshot = { id: '123', url: 'https://x.com/compose/articles/edit/123', content, titleInputs: [''],
    editorKind: 'draft-js', saved: { title: '', cover: null, media: ['101', '100', '102'] } };
  const map = verifyInjectedMedia(view, uploaded);
  assert.deepEqual(uploaded.map(image => map.get(image.source)?.id), ['100','101','102']);
  assert.ok([...map.values()].every(m => m.serverOnly && !m.localId));
  const legacy = uploaded.map(m => ({ ...m, serverOnly: false, localId: 'local-' + m.id }));
  const reverse = verifyInjectedMedia({ ...view, editorKind: 'lexical' }, legacy);
  assert.ok([...reverse.values()].every(m => m.serverOnly && !m.localId));
  assert.throws(() => verifyInjectedMedia(view, [uploaded[1]!, ...uploaded.slice(1)]), /重复/);
  assert.throws(() => verifyInjectedMedia(view, [{ ...uploaded[0]!, category: 'Other' }, ...uploaded.slice(1)]), /无法唯一对应/);
  view.saved!.media.pop();
  assert.throws(() => verifyInjectedMedia(view, uploaded), /绑定/);
  view.saved!.media.push('102', '103');
  assert.throws(() => verifyInjectedMedia(view, uploaded), /数量/);
  content.blocks[0]!.entity_ranges = content.blocks[1]!.entity_ranges;
  assert.throws(() => verifyInjectedMedia(view, uploaded), /重复/);
});

test('Lexical ignores a stale empty hook only when the visible photos and current article props agree', async () => {
  const page = lexicalPage(), run = await compiled;
  const asset = { id: '111', source: 'file', localId: '', category: 'DraftTweetImage', serverOnly: true };
  page.set(serializeContent([{ type: 'image', source: 'file', alt: '' }], new Map([['file', asset]])));
  Object.assign(page.editorHook, { title: '', contentState: serializeContent([], new Map()), mediaEntities: [] });
  const read = (mediaOnly: boolean) => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', mediaOnly });
  for (const mode of [true, false]) assert.deepEqual(contentMediaIds((await read(mode)).content), ['111']);
  page.live()[0]!.embed!.mediaIds = ['222'];
  for (const mode of [true, false]) assert.equal((await read(mode)).content, null);
});

test('Lexical checks the confirmed photo IDs again at the native input even if the previous poll succeeded', async () => {
  const page = lexicalPage(), run = await compiled;
  const asset = { id: '111', source: 'file', localId: '', category: 'DraftTweetImage', serverOnly: true };
  page.set(serializeContent([{ type: 'image', source: 'file', alt: '' }], new Map([['file', asset]])));
  const send = (mediaIds: string[]) => run<{ state: string }>(page.bridge, { ...uploadAction(), mediaIds } as PageAction);
  assert.equal((await send([])).state, 'not-submitted');
  assert.equal((await send(['222'])).state, 'not-submitted');
  page.record.media_entities = [];
  assert.equal((await send(['111'])).state, 'not-submitted');
  assert.equal(page.submitted.length, 0);
  page.record.media_entities = [{ media_id: '111' }];
  assert.equal((await send(['111'])).state, 'submitted');
  assert.equal(page.submitted.length, 1);
});

test('Lexical waits for existing text on mount and checks visible text beside Markdown before handoff', async () => {
  const run = await compiled, page = lexicalPage();
  const content = serializeContent([
    { type: 'text', text: 'Original', kind: 'unstyled', links: [], styles: [] },
    { type: 'markdown', markdown: 'code' },
  ], new Map());
  const view = () => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  page.record.content_state = content;
  assert.equal((await view()).content, null);
  page.set(content);
  assert.ok((await view()).content);
  page.live()[0]!.children![0]!.text = 'Edited';
  assert.equal((await view()).content, null);
  await assertNotSubmitted(page, /编辑器尚未准备好/);
  assert.equal(page.direct.assignments, 0);
});

function numberedTable() {
  const rows = [['Step', 'Action', 'Details', 'Result'], ...Array.from({length: 9}, (_, i) => ['Step ' + i, 'A | B', 'test', 'done'])];
  const markdown = ['| Step | Action | Details | Result |', '|---|---|---|---|',
    ...rows.slice(1).map((row, i) => '| ' + (i + 1) + '. ' + row[0] + ' | A \\| B | **test** | [done](https://example.org) |')].join('\n');
  const node: Live = { type: 'table', children: rows.map((row, r) => ({ type: 'tablerow', children: row.map((text, c) => ({
    type: 'tablecell', children: r && c === 0
      ? [{ type: 'list', listType: 'number', start: r, children: [{ type: 'listitem', children: [{ text }] }] }]
      : [{ type: 'paragraph', children: [{ text }] }],
  })) })) };
  return { node, markdown };
}

test('Lexical validates 40 table cells, list numbering, Markdown position and edits before file dispatch', async () => {
  const run = await compiled, page = lexicalPage(), { markdown, node } = numberedTable();
  const body = serializeContent([
    { type: 'text', text: 'Title', kind: 'header-two', styles: [], links: [] },
    { type: 'markdown', markdown },
    { type: 'text', text: 'After', kind: 'blockquote', styles: [], links: [] },
  ], new Map());
  page.set(body);
  page.live()[0]!.type = 'heading';
  page.live()[1] = node;
  page.live()[2]!.type = 'quote';
  const read = () => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  const view = await read();
  assert.ok(view.content);
  assert.equal(view.renderedMarkdown?.[0]?.kind, 'table');
  const action = { ...uploadAction(), renderedMarkdown: view.renderedMarkdown };
  const list = node.children![6]!.children![0]!.children![0]!;
  list.start = 3;
  const changed = await read();
  assert.equal(changed.content, null);
  assert.match(changed.readIssue!, /第 1 张表格第 7 行第 1 列/);
  assert.equal((await run<{state: string}>(page.bridge, action)).state, 'not-submitted');
  assert.equal(page.direct.assignments, 0);
  list.start = 6;
  node.children![1]!.children![1]!.children![0]!.children![0]!.text = 'changed';
  assert.match((await read()).readIssue!, /第 2 行第 2 列/);
  page.live()[1] = numberedTable().node;
  page.live().push(page.live().splice(1, 1)[0]!);
  assert.match((await read()).readIssue!, /数量或位置/);
  page.live().splice(1, 0, page.live().pop()!);
  assert.equal((await run<{state: string}>(page.bridge, action)).state, 'submitted');
  assert.equal(page.submitted.length, 1);
});

test('Lexical separates code, quotes and grouped list items and preserves code indentation and breaks', async () => {
  const run = await compiled, page = lexicalPage();
  const code = ['~~~js', '  let x = 1;', '', 'x++;', '~~~'].join('\n');
  const body = serializeContent([
    { type: 'text', kind: 'unordered-list-item', text: 'A', styles: [], links: [] },
    { type: 'text', kind: 'unordered-list-item', text: 'B', styles: [], links: [] },
    { type: 'markdown', markdown: code },
    { type: 'text', kind: 'blockquote', text: 'Quote', styles: [], links: [] },
  ], new Map());
  page.set(body);
  const first = { type: 'code-highlight', text: '  let x = 1;' };
  page.live().splice(0, 3, { type: 'list', children: [{ type: 'listitem', children: [{ text: 'A' }] }, { type: 'listitem', children: [{ text: 'B' }] }] },
    { type: 'code', children: [first, { type: 'linebreak' }, { type: 'linebreak' }, { text: 'x++;' }] });
  page.live()[2]!.type = 'quote';
  const read = () => run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
  assert.ok((await read()).content);
  first.text = first.text.trim();
  assert.match((await read()).readIssue!, /代码块/);
  first.text = '  ' + first.text;
  page.live()[2]!.children![0]!.text = 'Edited';
  assert.match((await read()).readIssue!, /正文文字/);
});

for (const reloaded of ['lexical', 'draft-js'] as const) test('Lexical completes 24 images and a cover after list changes, reordered IDs, a lost reply and reload into ' + reloaded, async t => {
  const run = await compiled, page = lexicalPage();
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', ((cb: () => void, delay: number) => { now += delay; queueMicrotask(cb); }) as unknown as typeof setTimeout);
  const images = Array.from({ length: 24 }, (_, index) => ({
    source: 'image-' + index, name: index + '.png', mime: 'image/png', base64: btoa('data-' + index),
  }));
  const cover = { source: 'cover', name: 'cover.png', mime: 'image/png', base64: btoa('cover') };
  const request: DraftRequest = { title: 'Article title', images, cover, blocks: [] };
  const { markdown } = numberedTable();
  const tableAfterUpload = markdown.replace('|---|---|---|---|', '| --- | --- | --- | --- |').replace(/^\| \d+\. /gm, '| ');
  request.blocks.push({ type: 'markdown', markdown });
  for (let i = 0; i < 3; i++) request.blocks.push({ type: 'text', kind: 'unstyled', text: 'https://example.org/' + i, links: [], styles: [] });
  for (let i = 0; i < 7; i++) request.blocks.push({ type: 'text', kind: 'unstyled', text: '\n', links: [], styles: [] });
  for (const asset of images) {
    request.blocks.push({ type: 'text', text: '📋 段落' + asset.source, kind: 'unstyled', styles: [{ style: 'Bold', offset: 3, length: 2 }], links: [] });
    request.blocks.push({ type: 'image', source: asset.source, alt: '' });
  }
  request.blocks.push({ type: 'markdown', markdown: 'code block' });
  const session: DraftSaveSession = {};
  const mutations: string[] = [];
  const events: string[] = [];
  let seed: XContent | undefined;
  let lost = false, created = 0, reloads = 0, bindingDelay = false, mediaReads = 0;
  const bridge: BrowserBridge = {
    async call(name, args) {
      if (name === 'browser_navigate' && String(args.url).includes('/edit/')) {
        page.reload();
        reloads++;
        if (reloads === 2 && reloaded === 'draft-js') {
          // Reopening the autosaved article can remove the visible markers as well.
          for (const row of page.live()[0]!.children!.slice(1)) {
            const list = row.children![0]!.children![0]!;
            list.type = 'paragraph';
          }
        }
      }
      return { content: [{ type: 'text', text: '- 0: (current) [X](https://x.com/home)' }] };
    },
    async evaluate<T>(expression: string): Promise<T> {
      if (expression.endsWith(')()')) { created++; return { previous: [], method: 'icon' } as T; }
      const action = JSON.parse(expression.slice(expression.lastIndexOf(')(') + 2, -1)) as PageAction | { operation: string; variables: Record<string, unknown> };
      if ('operation' in action) {
        mutations.push(action.operation);
        if (action.operation === 'ArticleEntityUpdateContent') {
          const data = action.variables.content_state as XContent;
          assert.doesNotMatch(JSON.stringify(data), /local_media_id|entity_key|serverOnly/);
          assert.equal(data.entity_map[0]!.value.data.markdown, markdown);
          assert.equal(data.blocks.filter(b => b.text === '\n').length, 7);
          assert.equal(data.entity_map.filter(e => e.value.type === 'LINK').length, 0);
          if (!seed) seed = data;
          page.set(data);
          page.live()[0] = numberedTable().node;
        }
        if (action.operation === 'ArticleEntityUpdateTitle') page.title.value = page.record.title = String(action.variables.title);
        if (action.operation === 'ArticleEntityUpdateCoverMedia') {
          page.record.cover_media_results = { result: { media_id: (action.variables.coverMedia as {media_id: string}).media_id } };
        }
        return { status: 200, body: { data: { updated: true } } } as T;
      }
      if (action.kind === 'toast') return true as T;
      const value = await run<DraftSnapshot>(page.bridge, action);
      // The compiled helper already decoded the browser result. The outer
      // save flow expects wire offsets at the boundary of its own bridge.
      if (action.kind === 'read' && !action.uploadId && !action.mediaOnly && reloads === 1 &&
          page.submitted.length === 25 && reloaded === 'draft-js') value.saved!.media = [];
      if (action.kind === 'read' && value.content && reloads === 2 && reloaded === 'draft-js') {
        // The in-process fixture shares its entity map with the page. Chrome
        // returns a separate value for every read.
        value.content = structuredClone(value.content);
        value.editorKind = 'draft-js';
        delete value.renderedMarkdown;
        value.saved!.media.reverse();
        for (const entry of (value.content as XContent).entity_map) {
          if (entry.value.type !== 'MEDIA') continue;
          const data = entry.value.data;
          data.mediaItems = (data.media_items as { media_id: string; media_category: string }[]).map(item =>
            ({ mediaId: item.media_id, mediaCategory: item.media_category }));
          delete data.media_items;
        }
      } else if (action.kind === 'read' && value.content) value.content = toXContentState(value.content as XContent);
      if (action.kind === 'read' && action.mediaOnly) {
        mediaReads++;
        assert.equal(value.renderedMarkdown, undefined);
        assert.ok((value.content as XContent).blocks.every(b => b.type === 'atomic'));
        assert.ok((value.content as XContent).entity_map.every(e => e.value.type === 'MEDIA'));
      }
      if (action.kind === 'upload') {
        assert.equal(action.additional?.length, 0);
        const body = structuredClone(seed!);
        body.entity_map[0]!.value.data.markdown = tableAfterUpload;
        for (const block of body.blocks) {
          if (block.text === '\n') block.text = '';
          if (block.text.startsWith('https://')) {
            const key = body.entity_map.length;
            block.entity_ranges.push({ key, offset: 0, length: block.text.length });
            body.entity_map.push({ key: String(key), value: { type: 'LINK', mutability: 'Mutable', data: { url: block.text } } });
          }
        }
        // Rebuild the entity map in reverse upload order. No local IDs are present.
        for (let i = page.submitted.length; i > 0; i--) {
          const key = body.entity_map.length;
          body.blocks.push({ key: 'm' + key, type: 'atomic', text: ' ', data: {}, entity_ranges: [{ key, offset: 0, length: 1 }], inline_style_ranges: [] });
          body.entity_map.push({ key: String(key), value: { type: 'MEDIA', mutability: 'Immutable',
            data: { media_items: [{ media_id: String(1000 + i), media_category: 'DraftTweetImage' }] } } });
        }
        page.set(body);
        page.live()[0] = numberedTable().node;
        bindingDelay = true;
        if (!lost && page.submitted.length === 7) { lost = true; throw new Error('Lost upload response'); }
      } else if (bindingDelay && action.kind === 'read' && action.uploadId) {
        bindingDelay = false;
        value.saved!.media = value.saved!.media.slice(1);
      }
      return value as T;
    },
    async close() {},
  };
  const save = () => saveDraft(bridge, request, () => {}, (event, details) => {
    if (event === 'media-entry' || event === 'draft-entry') events.push(String(details?.action));
  }, session);
  await assert.rejects(save(), /Lost upload response/);
  assert.equal(page.submitted.length, 7);
  assert.ok(session.resumable);
  const result = await save();
  assert.equal(result.id, '123');
  assert.equal(result.warning, undefined);
  assert.ok(mediaReads >= 25 * 3);
  assert.equal(created, 1);
  assert.equal(reloads, reloaded === 'draft-js' ? 3 : 2);
  assert.equal(page.submitted.length, 25);
  assert.deepEqual(page.submitted.map(file => file.name), [...images, cover].map(asset => asset.name));
  assert.equal(page.record.cover_media_results?.result.media_id, '1025');
  assert.deepEqual(contentMediaIds(page.record.content_state), images.map((_, index) => String(1001 + index)));
  assert.deepEqual(mutations, ['ArticleEntityUpdateContent', 'ArticleEntityUpdateTitle', 'ArticleEntityUpdateContent', 'ArticleEntityUpdateCoverMedia']);
  assert.equal(events[0], 'icon');
  assert.equal(events.filter(v => v === 'body-input').length, 24);
  assert.equal(page.cover.assignments + page.inactive.assignments + page.insert.clicked, 0);
});

function photoEditor(options: { wrapped?: boolean; wrongSave?: boolean; compact?: boolean; rebuild?: 'emoji' | 'text' | 'style' | 'link' | 'media' } = {}) {
  type Item = { mediaId: string; localMediaId: number; mediaCategory: string };
  const entities = new Map<string, { mediaItems: Item[] }>();
  class Row {
    constructor(readonly key: string, readonly text: string, readonly entity?: string, readonly decoration?: string, readonly bold = false) {}
    getText() { return this.text; }
    getKey() { return this.key; }
    getType() { return this.entity ? 'atomic' : 'unstyled'; }
    getEntityAt() { return this.entity ?? this.decoration ?? null; }
    getCharacterList() {
      const char = { getEntity: () => this.getEntityAt(), getStyle: () => ({ toArray: () => this.bold ? ['BOLD'] : [] }), set: (_k: string, key: string) => key };
      return { get: () => char, toArray: () => [char], map: (fn: (v: typeof char) => string) => fn(char) };
    }
    merge(v: { key: string; characterList: string }) { return new Row(v.key, this.text, v.characterList); }
    findStyleRanges() {}
    findEntityRanges(_: unknown, fn: (start: number, end: number) => void) { if (this.getEntityAt()) fn(0, this.entity ? 1 : 2); }
  }
  class Content {
    constructor(readonly rows: Row[]) {}
    getBlockMap() {
      return { toArray: () => this.rows, clear: () => ({ withMutations: (fn: (m: Map<string, Row>) => void) => {
        const map = new Map<string, Row>(); fn(map); return [...map.values()];
      } }) };
    }
    getBlocksAsArray() { return this.rows; }
    getEntity(key: string) {
      if (key.startsWith('emoji-')) return { getType: () => 'TWEMOJI', getData: () => ({ key }), getMutability: () => 'IMMUTABLE' };
      if (key.startsWith('code-')) return { getType: () => 'MARKDOWN', getData: () => ({ markdown: key }), getMutability: () => 'MUTABLE' };
      if (key === 'link') return { getType: () => 'LINK', getData: () => ({ url: 'https://example.org' }), getMutability: () => 'MUTABLE' };
      return { getType: () => 'MEDIA', getData: () => entities.get(key), getMutability: () => 'IMMUTABLE' };
    }
    createEntity(_: string, _mutability: string, data: { mediaItems: Item[] }) {
      entities.set('single-' + entities.size, data); return this;
    }
    getLastCreatedEntityKey() { return [...entities.keys()].at(-1); }
    mergeEntityData(key: string, value: object) { Object.assign(entities.get(key)!, value); return this; }
    merge(values: { blockMap: Row[] }) { return new Content(values.blockMap); }
  }
  class EditorState {
    constructor(readonly content: Content) {}
    getCurrentContent() { return this.content; }
    getSelection() { return { merge: (v: object) => v }; }
    static forceSelection(s: EditorState) { return s; }
    static push(_: EditorState, c: Content) { return new EditorState(c); }
  }
  const album: AlbumProps = {
    allMedia: [], prevMediaEntityKeys: [], mediaEntityKeyToFilesMap: {}, mediaIdToLocalMediaIdMap: {},
    setPrevMediaEntityKeys(keys) { this.prevMediaEntityKeys = keys; },
    setMediaIdToLocalMediaIdMap(ids) { this.mediaIdToLocalMediaIdMap = ids; },
    setMediaEntityKeyToFilesMap(files) { this.mediaEntityKeyToFilesMap = files; },
  };
  const saved = {
    title: '', lifecycle_state: { lifecycle: 'Draft' }, media_entities: [] as { media_id: string }[],
    content_state: { blocks: [] as object[], entityMap: [] as object[] },
  };
  const changes: string[][] = [];
  const props = {
    editorState: new EditorState(new Content([new Row('empty', '')])),
    onChange(s: EditorState) {
      props.editorState = s;
      const order: string[] = [];
      const blocks = s.content.rows.map(row => {
        if (!row.entity) return { key: row.key, text: row.getText(), type: row.getType(), entityRanges: [] };
        if (row.entity.startsWith('code-')) return { key: row.key, entityRanges: [{ key: row.entity }] };
        const [photo] = entities.get(row.entity)!.mediaItems;
        assert.ok(photo);
        const original = album.allMedia.find(m => m.uploadId === photo.mediaId)!;
        assert.equal(photo.localMediaId, original.id);
        assert.equal(album.mediaIdToLocalMediaIdMap[photo.mediaId], original.id);
        assert.ok(album.prevMediaEntityKeys.includes(row.entity));
        assert.equal(album.mediaEntityKeyToFilesMap[row.entity]?.[0], original.originalMediaFile!.fileHandle);
        order.push(photo.mediaId);
        return { key: row.key, entityRanges: [{ key: row.entity }] };
      });
      changes.push(order);
      if (options.rebuild) {
        const rebuilt = s.content.rows.map(row => {
          if (!row.text.startsWith('📋')) return row;
          if (changes.length === 2) assert.equal(row.decoration, 'emoji-1', 'the second move keeps the current decoration');
          return new Row(row.key, options.rebuild === 'text' ? '📝 changed' : row.text, undefined,
            options.rebuild === 'link' ? 'link' : 'emoji-' + changes.length, options.rebuild === 'style');
        });
        props.editorState = new EditorState(new Content(rebuilt));
        if (options.rebuild === 'media') entities.get(rebuilt.find(row => row.entity)!.entity!)!.mediaItems[0]!.mediaId = 'replaced';
      }
      if (s.content.rows.at(-1)?.text === '') blocks.pop();
      saved.content_state = { blocks, entityMap: [...entities].map(([key, data]) => ({ key, value: { data } })) };
      if (options.wrongSave) saved.content_state.entityMap = [];
    },
  };
  let serial = 0;
  const page = mediaPage({ compactMedia: options.compact, accept: 'image/*', onSubmit(files) {
    const key = 'album-' + serial;
    const previews: File[] = [];
    const items = files.map(file => {
      const num = ++serial;
      const mediaId = 'id-' + num;
      const handle = options.wrapped ? new File([file], file.name, { type: file.type }) : file;
      const preview = new File(['preview'], 'preview.jpg');
      album.allMedia.unshift({ id: num, uploadId: mediaId, originalMediaFile: { fileHandle: handle } });
      album.allMedia.push({ id: 100 + num, originalMediaFile: { fileHandle: preview } });
      album.mediaIdToLocalMediaIdMap[mediaId] = 100 + num;
      previews.push(preview);
      saved.media_entities.unshift({ media_id: mediaId });
      return { mediaId, localMediaId: num, mediaCategory: 'DraftTweetImage' };
    });
    album.prevMediaEntityKeys.unshift(key);
    album.mediaEntityKeyToFilesMap[key] = previews.reverse();
    entities.set(key, { mediaItems: items.reverse() });
    const rows = props.editorState.content.rows;
    props.editorState = new EditorState(new Content([new Row('block-' + key, ' ', key), ...rows]));
  } });
  Object.assign(page.editor.__reactFiber$fixture, {
    stateNode: { update() {}, props },
    return: { stateNode: { props: album }, return: { memoizedProps: { value: { store: {
      getState: () => ({ entities: { articleEntities: { entities: { '123': saved } } } }),
    } } } } },
  });
  const seed = (content: XContent) => {
    props.editorState = new EditorState(new Content(content.blocks.map(b => {
      const markdown = content.entity_map[b.entity_ranges[0]?.key ?? -1]?.value.data.markdown;
      return new Row(b.key, b.text, typeof markdown === 'string' ? markdown : undefined, b.text.startsWith('📋') ? 'emoji-initial' : undefined);
    })));
  };
  return { page, album, props, saved, changes, seed };
}

const groupAction = (size: number): Extract<PageAction, { kind: 'upload' }> => {
  const assets = Array.from({ length: size }, (_, index) => ({ name: 'same.png', mime: 'image/png', base64: btoa(String(index)) }));
  return { kind: 'upload', id: '123', uploadId: 'group', asset: assets[0]!, additional: assets.slice(1) };
};

test('compiled multi-file handoff maps cloned same-name files by bytes and never repeats a token', async () => {
  const run = await compiled, { page } = photoEditor({ wrapped: true });
  const action = groupAction(4);
  await run(page.bridge, action);
  await run(page.bridge, action);
  const view = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123', uploadId: 'group' });
  assert.deepEqual([...view.upload!.fileIds!], ['id-1', 'id-2', 'id-3', 'id-4']);
  assert.equal(view.previewsReady, true);
  assert.deepEqual(page.calls.map(call => call.files.length), [4]);
  assert.equal(page.cover.assignments, 0);
});

test('single-only picker and oversized groups stop before handing off any files', async () => {
  const run = await compiled;
  for (const size of [3, 5]) {
    const { page } = photoEditor({ compact: size === 3 });
    const response = await run<{ state: string; singleOnly?: boolean }>(page.bridge, groupAction(size));
    assert.equal(response.state, 'not-submitted');
    if (size === 3) assert.ok(response.singleOnly);
    assert.equal(page.calls.length, 0);
  }
});

test('compiled split stops on missing originals, mismatched saved media and intervening edits', async () => {
  const run = await compiled;
  for (const kind of ['missing', 'saved', 'change']) {
    const { page, changes, album } = photoEditor({ wrongSave: kind === 'saved' });
    await run(page.bridge, groupAction(2));
    const snap = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
    if (kind === 'missing') album.allMedia.splice(0, 1);
    const before = snap.content as XContent;
    if (kind === 'change') before.blocks[0]!.text = 'edited';
    await assert.rejects(run(page.bridge, { kind: 'arrange', id: '123', layout: {
      documentId: snap.documentId!, before, positions: ['id-1', 'id-2'],
    } }), kind === 'missing' ? /原图/ : kind === 'change' ? /正文发生变化/ : /未确认 X 已保存/);
    assert.equal(changes.length, kind === 'saved' ? 2 : 0);
    assert.equal(page.calls.length, 1);
  }
});

for (const rebuild of ['emoji', 'text', 'style', 'link', 'media'] as const) {
  test('compiled two-stage move verifies content after editor decoration rebuild: ' + rebuild, async () => {
    const run = await compiled;
    const { page, changes, seed } = photoEditor({ rebuild });
    seed({ entity_map: [], blocks: [{ key: 'header', text: '📋 test', type: 'unstyled', data: {}, entity_ranges: [], inline_style_ranges: [] }] });
    await run(page.bridge, groupAction(2));
    const snap = await run<DraftSnapshot>(page.bridge, { kind: 'read', id: '123' });
    const before = snap.content as XContent;
    const emoji = before.entity_map.find(e => e.value.type === 'TWEMOJI')!;
    emoji.key = '999';
    before.blocks.at(-1)!.entity_ranges[0]!.key = 999;
    const action: PageAction = { kind: 'arrange', id: '123', layout: {
      documentId: snap.documentId!, before, positions: ['id-1', null, 'id-2'],
    } };
    if (rebuild === 'emoji') {
      assert.equal(await run(page.bridge, action), true);
      assert.equal(changes.length, 2);
    } else {
      await assert.rejects(run(page.bridge, action), /MXP_RELOCATION_UNSTABLE/);
      assert.equal(changes.length, 1);
    }
    assert.equal(page.calls.length, 1);
  });
}

for (const mode of ['normal', 'lost', 'cover', 'missing-id', 'gif', 'lost-arrange', 'images-only', 'retry-single', 'retry-cover']) {
  test('batch save with reverse album order and delayed preview binding: ' + mode, async t => {
    const run = await compiled;
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', ((cb: () => void, ms: number) => { now += ms; queueMicrotask(cb); }) as unknown as typeof setTimeout);
    const hasCover = mode === 'cover' || mode === 'retry-cover';
    const retry = mode.startsWith('retry-');
    const total = hasCover ? 13 : 12;
    const { page, saved, changes, seed } = photoEditor({ rebuild: hasCover ? 'emoji' : undefined });
    const images = Array.from({ length: 12 }, (_, i) => ({
      source: 'local-' + i, name: i + '.png', mime: 'image/png', base64: btoa('file-' + i),
    }));
    const request: DraftRequest = { images, title: 'Batch test', blocks: [] };
    for (const { source } of images) request.blocks.push(
      { type: 'text', kind: 'unstyled', text: 'before ' + source, links: [], styles: [] },
      { type: 'image', source, alt: '' },
    );
    request.blocks.push({ type: 'text', kind: 'unstyled', text: 'end', links: [], styles: [] });
    if (mode === 'images-only') request.blocks = request.blocks.filter(block => block.type === 'image');
    if (mode === 'gif') images[4]!.mime = 'image/gif';
    if (hasCover) {
      // The reported article has 130 non-photo blocks, including 12 Markdown
      // entities, four emoji runs, 12 uploads, and an independent cover.
      for (let i = 0; i < 117; i++) {
        request.blocks.push(i < 12 ? { type: 'markdown', markdown: 'code-' + i } : {
          type: 'text', kind: 'unstyled', text: ([54, 76, 77, 88].includes(i) ? '📋 ' : '') + '示例段落'.repeat(14) + i, styles: [], links: [],
        });
      }
      request.cover = { ...images[0]!, name: 'cropped.png', source: 'separate', base64: btoa('cover') };
      if (!retry) request.blocks.push({ type: 'image', source: images[0]!.source, alt: '' });
    }
    const session: DraftSaveSession = {};
    let reads = 0, reloads = 0, lost = false, title = '', cover: string | null = null;
    let final: XContent | undefined;
    const writes: string[] = [];
    const bridge: BrowserBridge = {
      async call(name, args) {
        if (name === 'browser_navigate' && String(args.url).includes('/edit/')) { reloads++; page.reload(); }
        return { content: [{ type: 'text', text: '- 0: (current) [X](https://x.com/home)' }] };
      },
      async evaluate<T>(expr: string): Promise<T> {
        if (expr.endsWith(')()')) return { previous: [] } as T;
        const action = JSON.parse(expr.slice(expr.lastIndexOf(')(') + 2, -1)) as PageAction | { operation: string; variables: Record<string, unknown> };
        if ('operation' in action) {
          writes.push(action.operation);
          if (action.operation === 'ArticleEntityUpdateTitle') title = String(action.variables.title);
          if (action.operation === 'ArticleEntityUpdateCoverMedia') cover = (action.variables.coverMedia as { media_id: string }).media_id;
          if (action.operation === 'ArticleEntityUpdateContent') {
            const body = action.variables.content_state as XContent;
            if (page.calls.length) final = body; else seed(body);
          }
          return { status: 200, body: { data: { result: true } } } as T;
        }
        if (action.kind === 'toast' || action.kind === 'focus') return true as T;
        if (action.kind === 'upload') {
          if (page.calls.length) assert.ok(reads >= 3, 'must wait for ready previews and a second stable read');
          if (retry && page.calls.length === 1 && !lost) {
            lost = true;
            assert.equal(action.additional?.length, 3);
            const click = page.insert.onClick;
            page.insert.onClick = () => {};
            try { return await run<T>(page.bridge, action); }
            finally { page.insert.onClick = click; }
          }
          reads = 0;
        }
        const value = await run<DraftSnapshot>(page.bridge, action);
        if (((mode === 'lost' && action.kind === 'upload') || (mode === 'lost-arrange' && action.kind === 'arrange')) && !lost) {
          lost = true; throw new Error('response lost');
        }
        if (action.kind === 'read') {
          if (action.uploadId) {
            if (++reads === 1) value.previewsReady = false;
            if (mode === 'missing-id' && value.upload?.fileIds) value.upload.fileIds[1] = null;
          }
          value.titleInputs = [title];
          value.saved = { title, cover, media: saved.media_entities.map(item => item.media_id) };
          if (final) value.content = final;
        }
        return value as T;
      },
      async close() {},
    };
    const retries: unknown[] = [];
    const save = () => saveDraft(bridge, request, () => undefined, (event, details) => {
      if (event === 'media_picker' && details?.state === 'not-submitted') retries.push(details);
    }, session);
    if (retry) {
      await assert.rejects(save(), new RegExp(`4/${total} 张，第 5–8 张图片尚未提交.*60 秒.*菜单`));
      assert.deepEqual(retries, [{ stage: 'upload-images', completed: 4, total, batchSize: 4, action: 'menu', retries: 1, elapsedMs: 60_000, state: 'not-submitted' }]);
      assert.equal(session.resumable, true);
      assert.equal(session.mediaUpload?.retryFrom, 5);
      assert.equal(session.mediaUpload?.pending, undefined);
      assert.equal(page.calls.length, 1);
    }
    if (mode === 'missing-id') {
      await assert.rejects(save(), /MXP_MEDIA_UPLOAD_TIMEOUT/);
      await assert.rejects(save(), /MXP_MEDIA_UPLOAD_TIMEOUT/);
      assert.equal(page.calls.length, 1);
      assert.equal(changes.length, 0);
      return;
    }
    if (mode.startsWith('lost')) await assert.rejects(save(), /response lost/);
    assert.equal((await save()).id, '123');
    assert.equal(reloads, 2);
    const expectedSizes = retry ? [4, ...Array(total - 4).fill(1)] : hasCover ? [4, 4, 4, 1] : mode === 'gif' ? [4, 1, 4, 3] : [4, 4, 4];
    assert.deepEqual(page.calls.map(c => c.files.length), expectedSizes);
    assert.equal(session.mediaUpload?.retryFrom, undefined);
    assert.deepEqual(page.calls.flatMap(c => c.files.map(f => f.name)), [...images.map(i => i.name), ...(hasCover ? ['cropped.png'] : [])]);
    assert.deepEqual(changes.at(-1), Array.from({ length: total }, (_, i) => 'id-' + (i + 1)));
    assert.equal(writes.filter(op => op === 'ArticleEntityUpdateContent').length, hasCover ? 2 : mode === 'images-only' ? 0 : 1);
    if (hasCover) {
      assert.equal(cover, 'id-13');
      assert.ok(!JSON.stringify(final).includes('id-13'));
      assert.equal(final?.entity_map.filter(e => e.value.type === 'MEDIA').length, retry ? 12 : 13);
      if (retry) assert.equal(final?.blocks.length, 142);
      assert.equal(final?.entity_map.filter(e => e.value.type === 'MARKDOWN').length, 12);
    }
  });
}
