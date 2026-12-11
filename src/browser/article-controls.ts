/** Serialized into the X page; keep all browser logic inside this function. */
export function createArticleDraft(): { previous: string[] } {
  if (location.hostname !== 'x.com' || location.pathname !== '/compose/articles') {
    throw new Error('MXP_PAGE_CHANGED: 页面已离开 X 文章列表，未创建草稿。');
  }
  const available = [...document.querySelectorAll<HTMLElement>('main button, main [role="button"]')].filter(button => {
    const native = button as HTMLButtonElement;
    if (button.tagName === 'BUTTON' && (native.type !== 'button' || native.disabled)) return false;
    if (button.getAttribute('aria-disabled') === 'true') return false;
    if (button.closest('a[href*="/articles/edit/"]')) return false;
    const bounds = button.getBoundingClientRect();
    const style = getComputedStyle(button);
    return bounds.width > 0 && bounds.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
  });
  const labelled = available.filter(button => button.tagName === 'BUTTON' && button.getAttribute('aria-label') === 'create');
  const articleAction = /^(?:write|new article|(?:write|create) (?:(?:an?|a new) )?article)$/i;
  const candidates = labelled.length ? labelled : available.filter(button => {
    const label = button.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim() ?? '';
    const text = button.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    return articleAction.test(label) || (articleAction.test(text) && (!label || /^create$/i.test(label)));
  });
  let [selected] = candidates;
  if (!selected) throw new Error('未找到新建文章入口，请等待 X 文章列表加载完成。');
  if (candidates.length > 1) {
    // The Articles list and its empty editor can both offer Write. The list
    // action sits above the empty editor action, so only use it if distinct.
    const [upper, lower] = candidates.sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
    if (labelled.length || candidates.length !== 2 || !upper || !lower || upper.getBoundingClientRect().bottom >= lower.getBoundingClientRect().top) {
      throw new Error(`MXP_CREATE_AMBIGUOUS: 找到 ${candidates.length} 个新建文章入口，无法确定安全的创建按钮。`);
    }
    selected = upper;
  }
  const previous = [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].flatMap(link => {
    const id = link.getAttribute('href')?.match(/\/articles\/edit\/(\d+)(?:[/?#]|$)/)?.[1];
    return id ? [id] : [];
  });
  selected.click();
  return { previous };
}
