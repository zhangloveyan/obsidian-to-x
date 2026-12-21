import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { createContext, runInContext } from 'node:vm';

class Control {
  clicked = 0;
  inMain = true;
  type = 'button';
  disabled = false;
  width = 40;
  height = 32;
  top = 0;
  display = 'block';
  visibility = 'visible';
  draftAncestor = false;
  hasFilter = false;
  icon = '';
  excluded = false;
  get parentElement() { return { querySelector: () => this.hasFilter ? {} : null }; }
  querySelector(selector: string) { return this.icon && selector === `svg[data-icon="${this.icon}"]` ? {} : null; }
  constructor(readonly tagName: 'BUTTON' | 'A' | 'DIV', readonly textContent = '', readonly attributes: Record<string, string> = {}) {}
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  getBoundingClientRect() { return { width: this.width, height: this.height, top: this.top, bottom: this.top + this.height }; }
  closest(selector: string) {
    if (selector.includes('aria-hidden')) return this.attributes['aria-hidden'] === 'true' || 'inert' in this.attributes ? {} : null;
    return this.draftAncestor || this.excluded || this.tagName === 'A' || this.attributes['aria-disabled'] === 'true' ||
      this.attributes['aria-haspopup'] || this.attributes['data-slot'] === 'xds-menu-trigger' ? {} : null;
  }
  click(): void { this.clicked++; }
}

const compiled = (async () => {
  const bundle = await build({ entryPoints: ['src/browser/article-controls.ts'], bundle: true, platform: 'node', format: 'cjs', target: 'es2022', minify: false, write: false });
  const module = { exports: {} as { createArticleDraft(): { previous: string[] } } };
  runInContext(bundle.outputFiles[0]!.text, createContext({ module }));
  return module.exports.createArticleDraft.toString();
})();

async function create(controls: Control[], location = { hostname: 'x.com', pathname: '/compose/articles' }, loading = false) {
  const document = {
    querySelector(selector: string) { return selector === 'main' && !loading ? {} : null; },
    querySelectorAll(selector: string) {
      if (selector.includes('progressbar')) return [];
      if (selector === 'main button, main [role="button"]') {
        return controls.filter(control => control.inMain && (control.tagName === 'BUTTON' || control.getAttribute('role') === 'button'));
      }
      assert.equal(selector, 'a[href]');
      return controls.filter(control => control.tagName === 'A' && control.getAttribute('href') !== null);
    },
  };
  const context = createContext({ location, document, getComputedStyle: (control: Control) => ({ display: control.display, visibility: control.visibility }) });
  // Execute the emitted function in a fresh page realm with no host closures.
  return runInContext(`(${await compiled})()`, context) as { previous: string[]; method: string };
}

const createButton = (text = '') => new Control('BUTTON', text, { 'aria-label': 'create' });

test('serialized create action uses the observed label regardless of visible language and records existing drafts before clicking', async () => {
  for (const text of ['', '撰写', '撰寫', 'Créer', '新規', '글 작성']) {
    const button = createButton(text);
    const draft = new Control('A', 'Existing article', { href: '/compose/articles/edit/123' });
    const outsideDraft = new Control('A', 'Earlier article', { href: 'https://x.com/compose/articles/edit/456?from=list' });
    outsideDraft.inMain = false;
    const unrelated = new Control('A', '', { href: '/compose/articles/edit/123invalid' });
    button.click = () => {
      button.clicked++;
      draft.attributes.href = '/compose/articles/edit/999';
    };
    const result = await create([button, draft, outsideDraft, unrelated]);
    assert.deepEqual([...result.previous], ['123', '456']);
    assert.equal(button.clicked, 1);
    assert.equal(draft.clicked, 0);
    assert.equal(outsideDraft.clicked, 0);
  }
});

test('unknown labels, compose links and arbitrary SVG controls cannot create an article', async () => {
  const controls = [
    ...['Create', 'Créer', '新規', '글 작성'].map(text => new Control('BUTTON', text)),
    new Control('BUTTON', 'Write', { 'aria-label': 'compose' }),
    new Control('BUTTON', '', { 'aria-label': '创建' }),
    new Control('BUTTON', '', { 'aria-label': 'Create' }),
    new Control('A', '撰写', { 'data-testid': 'empty_state_button_text', href: '/compose/articles' }),
    new Control('A', '', { role: 'button', 'aria-label': 'create' }),
  ];
  const iconOnly = new Control('BUTTON');
  Object.assign(iconOnly, { querySelectorAll: () => [{ getAttribute: () => 'M0 0h24v24' }] });
  controls.push(iconOnly);
  await assert.rejects(() => create(controls), /文章列表已打开.*未找到新建文章入口/);
  await assert.rejects(() => create([], undefined, true), /文章列表尚未加载完成/);
  assert.ok(controls.every(control => control.clicked === 0));
});

function articleIcon(text = '') {
  const control = new Control('BUTTON', text, { 'data-slot': 'xds-button' });
  control.icon = 'icon-edit-plus';
  return control;
}

test('the article icon wins over old create and write controls in any locale', async () => {
  for (const text of ['撰写', '撰寫', 'Write', 'Rédiger', '記事を書く', '글 작성', 'كتابة', '']) {
    const header = articleIcon(text);
    header.hasFilter = true;
    const menu = new Control('BUTTON', '草稿', { 'data-slot': 'xds-menu-trigger', 'aria-haspopup': 'menu' });
    const side = new Control('BUTTON', text, { 'data-slot': 'xds-button' });
    const legacy = createButton();
    const row = articleIcon(text); row.excluded = true;
    const result = await create([menu, side, row, legacy, header]);
    assert.equal(result.method, 'icon');
    assert.deepEqual([menu.clicked, side.clicked, row.clicked, legacy.clicked, header.clicked], [0, 0, 0, 0, 1]);
  }
});

test('ambiguous icons stop before falling back, menu and disabled controls are never selected', async () => {
  const a = articleIcon(), b = articleIcon(), legacy = createButton();
  await assert.rejects(create([a, b, legacy]), /MXP_CREATE_AMBIGUOUS/);
  assert.deepEqual([a.clicked, b.clicked, legacy.clicked], [0, 0, 0]);
  a.attributes['aria-haspopup'] = 'menu';
  b.attributes.inert = '';
  assert.equal((await create([a, b, legacy])).method, 'create');
  assert.deepEqual([a.clicked, b.clicked, legacy.clicked], [0, 0, 1]);
});

test('Chinese text fallback resolves the filter group even on a narrow layout', async () => {
  for (const label of ['撰写', '撰寫']) {
    const panel = new Control('BUTTON', label);
    const header = new Control('BUTTON', '', { 'aria-label': label });
    header.hasFilter = true;
    assert.equal((await create([panel, header])).method, 'label');
    assert.deepEqual([panel.clicked, header.clicked], [0, 1]);
  }
});

test('multiple usable create buttons are rejected before any click', async () => {
  const first = createButton(), second = createButton('撰写');
  await assert.rejects(() => create([first, second]), /MXP_CREATE_AMBIGUOUS.*2/);
  assert.deepEqual([first.clicked, second.clicked], [0, 0]);
});

test('English Articles with two Write buttons clicks the list header and records existing drafts', async () => {
  const emptyEditor = new Control('BUTTON', 'Write');
  emptyEditor.top = 480;
  const header = new Control('DIV', ' Write ', { role: 'button', 'aria-label': 'Write an article' });
  header.top = 80;
  const draft = new Control('A', 'Earlier draft', { href: '/compose/articles/edit/123' });
  const result = await create([emptyEditor, draft, header]);
  assert.deepEqual([...result.previous], ['123']);
  assert.deepEqual([header.clicked, emptyEditor.clicked, draft.clicked], [1, 0, 0]);
});

test('a single English Write button works and the legacy create label keeps priority', async () => {
  const write = new Control('BUTTON', 'Write');
  await create([write]);
  const legacy = createButton('撰写');
  await create([write, legacy]);
  assert.deepEqual([write.clicked, legacy.clicked], [1, 1]);
});

test('English Articles accepts explicit article actions in visible and accessible labels', async () => {
  const controls = [
    new Control('BUTTON', 'New Article'),
    new Control('BUTTON', 'Create an article'),
    new Control('BUTTON', '', { 'aria-label': 'Write a new article' }),
  ];
  for (const button of controls) {
    await create([button]);
    assert.equal(button.clicked, 1);
  }
});

test('overlapping English Write controls are rejected before any click', async () => {
  const first = new Control('BUTTON', 'Write');
  const second = new Control('BUTTON', 'Write');
  second.top = 8;
  await assert.rejects(() => create([first, second]), /MXP_CREATE_AMBIGUOUS.*2/);
  assert.deepEqual([first.clicked, second.clicked], [0, 0]);
});

test('unavailable controls, buttons outside main and controls inside draft links are excluded', async () => {
  const disabled = createButton(); disabled.disabled = true;
  const ariaDisabled = createButton(); ariaDisabled.attributes['aria-disabled'] = 'true';
  const hidden = createButton(); hidden.display = 'none';
  const invisible = createButton(); invisible.visibility = 'hidden';
  const collapsed = createButton(); collapsed.visibility = 'collapse';
  const zeroWidth = createButton(); zeroWidth.width = 0;
  const zeroHeight = createButton(); zeroHeight.height = 0;
  const submit = createButton(); submit.type = 'submit';
  const reset = createButton(); reset.type = 'reset';
  const outside = createButton(); outside.inMain = false;
  const inDraft = createButton(); inDraft.draftAncestor = true;
  const excluded = [disabled, ariaDisabled, hidden, invisible, collapsed, zeroWidth, zeroHeight, submit, reset, outside, inDraft];
  const valid = createButton();
  await create([...excluded, valid]);
  assert.equal(valid.clicked, 1);
  assert.ok(excluded.every(control => control.clicked === 0));
  await assert.rejects(() => create(excluded), /未找到新建文章入口/);
  assert.ok(excluded.every(control => control.clicked === 0));
});

test('a different site or route never clicks an otherwise valid create control', async () => {
  for (const location of [
    { hostname: 'example.com', pathname: '/compose/articles' },
    { hostname: 'x.com.example.com', pathname: '/compose/articles' },
    { hostname: 'x.com', pathname: '/home' },
    { hostname: 'x.com', pathname: '/compose/articles/edit/123' },
  ]) {
    const button = createButton();
    await assert.rejects(() => create([button], location), /MXP_PAGE_CHANGED/);
    assert.equal(button.clicked, 0);
  }
});
