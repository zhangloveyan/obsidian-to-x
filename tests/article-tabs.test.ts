import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { BrowserBridge } from '../src/model';
import { openArticleList, probeTabs } from '../src/browser/article-tabs';

const blank = '- 0: (current) [](about:blank)';
const home = '- 0: (current) [Home / X](https://x.com/home)';
const articleList = 'https://x.com/compose/articles';

function browser(rows = blank) {
  const actions: string[] = [];
  const page = {
    location: { href: 'about:blank' }, window: { opener: null as object | null },
    document: { body: { childNodes: [] as string[] }, title: '', designMode: 'off' },
    performance: { timeOrigin: 1500.25 },
  };
  const bridge: BrowserBridge = {
    async call(name, args) {
      if (name === 'browser_navigate') {
        assert.equal(args.url, articleList);
        actions.push('navigate');
        return {};
      }
      assert.equal(name, 'browser_tabs');
      assert.notEqual(args.action, 'close');
      actions.push(args.action === 'select' ? 'select-' + args.index : String(args.action));
      return { content: [{ type: 'text', text: '### Result\r\n' + rows + '\r\n### Page\r\n- Page URL: about:blank' }] };
    },
    async evaluate<T>(expression: string) {
      actions.push('check-blank');
      return runInNewContext('(' + expression + ')()', page) as T;
    },
    async close() { throw new Error('must keep the browser connection open'); },
  };
  return { bridge, actions, page, show: (next: string) => { rows = next; } };
}

test('reuse the only connection blank once, including after Test connection and later probes', async t => {
  let now = 1500;
  t.mock.method(Date, 'now', () => now);
  for (const row of [blank, '- 0: (current) [about:blank](about:blank)']) {
    const run = browser(row);
    now = 1500;
    await probeTabs(run.bridge, 1000);
    now = 8000;
    await probeTabs(run.bridge);
    assert.deepEqual(run.actions, ['list', 'list']);
    assert.equal(await openArticleList(run.bridge), 'reuse-blank');
    assert.deepEqual(run.actions, ['list', 'list', 'list', 'check-blank', 'navigate']);
    assert.equal(await openArticleList(run.bridge), 'new');
    assert.deepEqual(run.actions.slice(-3), ['list', 'new', 'navigate']);
  }
});

test('when the previous tab closed, MCP can create a new blank during a retained connection probe', async t => {
  const run = browser(home);
  t.mock.method(Date, 'now', () => 1500);
  await probeTabs(run.bridge, 1000);
  run.show(blank);
  await probeTabs(run.bridge);
  assert.equal(await openArticleList(run.bridge), 'reuse-blank');
  assert.ok(!run.actions.includes('new'));
});

test('prefer a real X page over the blank without using a title link, an editor, or another site', async () => {
  const run = browser();
  await probeTabs(run.bridge, 1000);
  run.show([
    blank, '- 1: [ref](https://x.com/home) [work](https://example.com/)',
    '- 2: [X](https://x.com.example.com/)', '- 3: [X](https://x.com/compose/articles/edit/456)',
    '- 4: [X](https://x.com/compose/post)', '- 5: [Articles](https://x.com/compose/articles)',
  ].join('\n'));
  assert.equal(await openArticleList(run.bridge), 'reuse-x');
  assert.deepEqual(run.actions, ['list', 'list', 'select-5', 'navigate']);
});

test('a prior blank, a replacement at the same index and a modified document all stay untouched', async t => {
  let now = 1600;
  t.mock.method(Date, 'now', () => now);
  for (const change of ['earlier', 'later', 'content', 'editor', 'popup', 'other-url', 'unreadable'] as const) {
    const run = browser();
    now = 1600;
    await probeTabs(run.bridge, 1000);
    now = 3000;
    if (change === 'earlier') run.page.performance.timeOrigin = 999;
    if (change === 'later') run.page.performance.timeOrigin = 2300;
    if (change === 'content') run.page.document.body.childNodes.push('notes');
    if (change === 'editor') run.page.document.designMode = 'on';
    if (change === 'popup') run.page.window.opener = {};
    if (change === 'other-url') run.page.location.href = 'https://example.com/';
    if (change === 'unreadable') run.bridge.evaluate = async () => { throw new Error('Not available'); };
    await probeTabs(run.bridge);
    assert.equal(await openArticleList(run.bridge), 'new', change);
    assert.deepEqual(run.actions.slice(-2), ['new', 'navigate']);
  }
});

test('never borrow an ambiguous blank, a Chrome new tab, an editor or an unrecognized list', async () => {
  for (const rows of [blank + '\n- 1: [](about:blank)', '- 0: (current) [](chrome://newtab/)', '- 0: (current) [X](https://x.com/compose/articles/edit/1)',
    '- 0: (current) [my project](https://example.com/)', '- 0: (current) [](about:blank#notes)', 'unknown']) {
    const run = browser(rows);
    await probeTabs(run.bridge, 1000);
    assert.equal(await openArticleList(run.bridge), 'new');
    assert.deepEqual(run.actions, ['list', 'list', 'new', 'navigate']);
  }
});

test('a blank requires its own connection probe and loses eligibility after the tab changes', async () => {
  const first = browser(), second = browser();
  await probeTabs(first.bridge, 1000);
  assert.equal(await openArticleList(second.bridge), 'new');
  first.show(home);
  await probeTabs(first.bridge);
  first.show(blank);
  assert.equal(await openArticleList(first.bridge), 'new');
  assert.ok(!first.actions.includes('check-blank'));
});
