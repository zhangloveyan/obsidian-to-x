/** Serialized into the X page; keep all browser logic inside this function. */
export function createArticleDraft(): { previous: string[]; method: 'icon' | 'create' | 'label' } {
  if (location.hostname !== 'x.com' || location.pathname !== '/compose/articles') {
    throw new Error('MXP_PAGE_CHANGED: 页面已离开 X 文章列表，未创建草稿。');
  }
  const visible = (node: HTMLElement) => {
    const bounds = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return bounds.width > 0 && bounds.height > 0 && style.display !== 'none' && style.visibility === 'visible' &&
      !node.closest('[aria-hidden="true"], [inert], [hidden]');
  };
  const available = [...document.querySelectorAll<HTMLElement>('main button, main [role="button"]')].filter(button => {
    const native = button as HTMLButtonElement;
    if (button.tagName === 'BUTTON' && (native.type !== 'button' || native.disabled)) return false;
    if (button.closest('a, li, nav, [role="listitem"], [role="menu"], [role="dialog"], [aria-disabled="true"], [aria-haspopup], [data-slot="xds-menu-trigger"], [data-slot="xds-context-menu-trigger"]')) return false;
    return visible(button);
  });
  const icons = available.filter(button => button.tagName === 'BUTTON' && button.getAttribute('data-slot') === 'xds-button' &&
    button.querySelector('svg[data-icon="icon-edit-plus"]'));
  const labelled = available.filter(button => button.tagName === 'BUTTON' && button.getAttribute('aria-label') === 'create');
  const method = icons.length ? 'icon' : labelled.length ? 'create' : 'label';
  const articleAction = /^(?:撰写|撰寫|写文章|寫文章|新建文章|write|new article|(?:write|create) (?:(?:an?|a new) )?article)$/i;
  const candidates = icons.length ? icons : labelled.length ? labelled : available.filter(button => {
    const label = button.getAttribute('aria-label')?.replace(/\s+/g, ' ').trim() ?? '';
    const text = button.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    return articleAction.test(label) || (articleAction.test(text) && (!label || /^create$/i.test(label)));
  });
  let [selected] = candidates;
  if (!selected) {
    if (!document.querySelector('main') || [...document.querySelectorAll<HTMLElement>('main [role="progressbar"], main [aria-busy="true"]')].some(visible)) {
      throw new Error('X 文章列表尚未加载完成，请等页面显示后重试。');
    }
    throw new Error('X 文章列表已打开，但未找到新建文章入口。请检查是否可以手动撰写文章。');
  }
  if (candidates.length > 1) {
    // In the split layout the list action shares a group with the filter.
    const headers = candidates.filter(button => button.parentElement?.querySelector('[data-slot="xds-menu-trigger"][aria-haspopup="menu"]'));
    const [upper, lower] = candidates.sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
    if (method === 'label' && candidates.length === 2 && headers.length === 1) selected = headers[0]!;
    else if (method === 'label' && candidates.length === 2 && !headers.length && upper && lower && upper.getBoundingClientRect().bottom < lower.getBoundingClientRect().top) {
      selected = upper;
    } else {
      throw new Error(`MXP_CREATE_AMBIGUOUS: 找到 ${candidates.length} 个新建文章入口，无法确定安全的创建按钮。`);
    }
  }
  const previous = [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].flatMap(link => {
    const id = link.getAttribute('href')?.match(/\/articles\/edit\/(\d+)(?:[/?#]|$)/)?.[1];
    return id ? [id] : [];
  });
  selected.click();
  return { previous, method };
}
