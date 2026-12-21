import type { BrowserBridge } from '../model';

const articles = 'https://x.com/compose/articles';
// The extension turns its own connection page into about:blank. An MCP tab
// index alone cannot identify it after the user closes or replaces that tab.
type TabAction = 'reuse-x' | 'reuse-blank' | 'new';
const initialBlanks = new WeakMap<BrowserBridge, { from: number; until: number }>();

function tabRows(result: unknown): string[] {
  let text = '';
  if (typeof result === 'string') text = result;
  else if (result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)) {
    text = result.content.flatMap((item: unknown) =>
      item && typeof item === 'object' && 'text' in item && typeof item.text === 'string' ? [item.text] : []).join('\n');
  }
  // MCP may repeat the list under "Open tabs" and append page details.
  const body = text.split(/^### Result\s*$/m, 2).at(-1)!.split(/^### /m, 1)[0]!;
  return body.split(/\r?\n/).map(line => line.trim()).filter(line => /^-\s*\d+:/.test(line));
}

function onlyBlank(rows: string[]): boolean {
  return rows.length === 1 && /^-\s*0:\s*\(current\)\s*\[(?:about:blank)?\]\(about:blank\)$/.test(rows[0]!);
}

/** The extension opens a blank on connection. MCP can also create one during
 * a later list call if the user closed the last controlled page. Never widen
 * a previous probe's time window to include pages opened between operations. */
export async function probeTabs(bridge: BrowserBridge, connectingAt = Date.now()): Promise<void> {
  const rows = tabRows(await bridge.call('browser_tabs', { action: 'list' }));
  if (!onlyBlank(rows)) initialBlanks.delete(bridge);
  else if (!initialBlanks.has(bridge)) initialBlanks.set(bridge, { from: connectingAt, until: Date.now() });
}

function xTab(rows: string[]): number | undefined {
  for (const row of rows) {
    // Read the destination, never a link embedded in the tab title.
    const match = /^-\s*(\d+):\s*(?:\(current\)\s*)?\[.*\]\((.*)\)$/.exec(row);
    if (!match || !/^https:\/\/(?:www\.)?(?:x|twitter)\.com(?:[/?#]|$)/i.test(match[2]!)) continue;
    const path = new URL(match[2]!).pathname;
    if (/^\/(?:compose(?:\/|$)|i\/articles\/edit(?:\/|$))/.test(path) && !/^\/compose\/articles\/?$/.test(path)) continue;
    return Number(match[1]);
  }
}

/** Runs in Chrome. No page content or persistent marker leaves the tab. */
function blankCreatedAt(): number | null {
  if (location.href !== 'about:blank' || window.opener || document.body?.childNodes.length !== 0 ||
      document.designMode === 'on' || (document.title && document.title !== 'about:blank')) return null;
  return performance.timeOrigin;
}

export async function openArticleList(bridge: BrowserBridge): Promise<TabAction> {
  const initial = initialBlanks.get(bridge);
  initialBlanks.delete(bridge);
  const rows = tabRows(await bridge.call('browser_tabs', { action: 'list' }));
  const existing = xTab(rows);
  let action: TabAction = 'new';
  if (existing !== undefined) {
    await bridge.call('browser_tabs', { action: 'select', index: existing });
    action = 'reuse-x';
  } else if (initial && onlyBlank(rows)) {
    const created = await bridge.evaluate<number | null>(blankCreatedAt.toString(), 5000).catch(() => null);
    // Chrome reports fractional milliseconds, while Date.now() returns integers.
    if (typeof created === 'number' && created >= initial.from && Math.floor(created) <= initial.until) action = 'reuse-blank';
  }
  if (action === 'new') await bridge.call('browser_tabs', { action: 'new' });
  await bridge.call('browser_navigate', { url: articles });
  return action;
}
