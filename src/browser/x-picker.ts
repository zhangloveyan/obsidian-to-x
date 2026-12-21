export type PickerStep = 'previous-dialog' | 'toolbar' | 'menu' | 'picker';
export interface PickerStatus {
  step: PickerStep;
  retries: number;
  elapsedMs: number;
  method?: 'body-input' | 'toolbar-icon' | 'toolbar-group' | 'toolbar-label';
  menu?: 'icon' | 'label' | 'gif-pair';
}

/** Serialized into the page. Never assign files or dismiss a user's dialog here. */
export async function openBodyPicker(editor: HTMLElement, id: string, status: PickerStatus): Promise<HTMLInputElement> {
  const started = Date.now();
  const deadline = started + 60_000;
  const dialogSelector = '[role="dialog"], [data-testid="sheetDialog"]';
  const visible = (node: HTMLElement) => node.getClientRects().length > 0 &&
    !node.closest('[aria-hidden="true"], [inert], [hidden]') && getComputedStyle(node).visibility === 'visible';
  const available = (node: HTMLElement) => !(node as HTMLButtonElement).disabled &&
    !node.closest('[aria-disabled="true"]') && visible(node);
  const hasDialog = () => [...document.querySelectorAll<HTMLElement>(dialogSelector)].some(visible);
  const hasMenu = () => [...document.querySelectorAll<HTMLElement>('[role="menu"], [role="menuitem"]')].some(visible);
  const lexical = editor.getAttribute('data-article-part') === 'body' && editor.getAttribute('data-lexical-editor') === 'true';
  const directInput = () => {
    // The new editor has three hidden inputs: cover, an inert floating toolbar,
    // and a multiple file input that is a direct sibling of the body.
    const parent = editor.parentElement;
    if (!parent || editor.closest('[inert], [hidden], [aria-hidden="true"]')) return;
    const matches = [...parent.querySelectorAll<HTMLInputElement>('input[type="file"][multiple]')].filter(input =>
      input.parentElement === parent && !input.closest('[inert], [aria-disabled="true"], [role="dialog"]') &&
      input.getAttribute('data-testid') !== 'fileInput' && /(?:^|,)\s*image\//i.test(input.accept));
    if (matches.length > 1) throw new Error('X 正文图片入口不唯一，未提交图片。');
    const input = matches[0];
    if (input?.files?.length) throw new Error('X 图片窗口已有选中的文件，请先检查并关闭该窗口。');
    return input && !input.disabled ? input : undefined;
  };
  const insertButton = () => {
    const isBodyControl = (button: HTMLElement) => !button.closest('a, li, nav, [role="listitem"], [role="menu"], [role="dialog"], [data-article-part="header-end"]') &&
      !button.querySelector('svg[data-icon="icon-photo-plus"]');
    const controls = [...document.querySelectorAll<HTMLElement>('main button, main [role="button"]')].filter(button =>
      available(button) && isBodyControl(button));
    const icons = controls.filter(button => button.getAttribute('aria-haspopup') === 'menu' &&
      button.getAttribute('data-slot') === 'xds-menu-trigger' && button.querySelector('svg[data-icon="icon-plus"]'));
    if (icons.length > 1) throw new Error('X 正文媒体入口不唯一，未提交图片。');
    if (icons.length) { status.method = 'toolbar-icon'; return icons[0]; }
    const toolbar = document.getElementById('toolbar-styling-buttons');
    const group = toolbar?.querySelector('[data-testid="btn-emoji"]')?.parentElement?.nextElementSibling;
    const buttons = [...(group?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const triggers = buttons.filter(button => button.getAttribute('aria-haspopup') === 'menu' && isBodyControl(button));
    if (triggers.length > 1) throw new Error('X 正文媒体入口不唯一，未提交图片。');
    if (triggers[0] && available(triggers[0])) { status.method = 'toolbar-group'; return triggers[0]; }
    const labels = controls.filter(button => {
      const label = button.getAttribute('aria-label') || button.textContent || '';
      return /^(?:insert|add media|插入|添加媒体|添加媒体内容|新增媒體|新增媒體內容)$/i.test(label.trim());
    });
    if (labels.length > 1) throw new Error('X 正文媒体入口不唯一，未提交图片。');
    if (labels.length) { status.method = 'toolbar-label'; return labels[0]; }
    // Original toolbar: only the exact, unlabelled two-button group next to
    // the emoji button may use its legacy order. Never guess in a changed group.
    if (!triggers.length && buttons.length === 2 && buttons[0] && available(buttons[0]) &&
        isBodyControl(buttons[0]) && !buttons[0].getAttribute('aria-label') && !buttons[0].getAttribute('aria-haspopup')) {
      status.method = 'toolbar-group';
      return buttons[0];
    }
  };
  let openedBy: HTMLElement | undefined;
  const mediaItem = () => {
    const menus = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].filter(visible);
    if (menus.length > 1) throw new Error('X 同时打开了多个菜单，未提交图片。');
    const controlsId = openedBy?.getAttribute('aria-controls');
    if (controlsId && menus[0]?.getAttribute('id') !== controlsId) return;
    const items = [...(menus[0] ?? document).querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(visible);
    const icons = items.filter(item => item.querySelector('svg[data-icon="icon-photo"], svg[data-icon="icon-media"], svg[data-icon="icon-image"]'));
    if (icons.length > 1) throw new Error('X 正文媒体菜单入口不唯一，未提交图片。');
    if (icons.length) { status.menu = 'icon'; return icons[0]; }
    const media = items.filter(item => /^(?:media|add media|媒体|媒體)$/i.test((item.getAttribute('aria-label') || item.textContent || '').trim()));
    if (media.length > 1) throw new Error('X 正文媒体菜单入口不唯一，未提交图片。');
    if (media.length === 1) { status.menu = 'label'; return media[0]; }
    const gifs = items.filter(item => /\bGIFs?\b/i.test(`${item.getAttribute('aria-label') ?? ''} ${item.textContent ?? ''}`));
    if (menus.length === 1 && items.length === 2 && gifs.length === 1) {
      status.menu = 'gif-pair';
      return items.find(item => item !== gifs[0]);
    }
  };
  const bodyInput = () => {
    // The cover input is always mounted. A body input can be hidden inside an
    // open sheet, so check the enclosing dialog rather than the input itself.
    const inputs = [...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="file"][multiple], [data-testid="sheetDialog"] input[type="file"]')]
      .filter(input => {
        const dialog = input.closest<HTMLElement>(dialogSelector);
        return dialog && visible(dialog) && !input.closest('[inert], [aria-disabled="true"]') &&
          !input.closest('[data-article-part="header-end"]');
      });
    if (inputs.length > 1) throw new Error('X 正文图片入口不唯一，未提交图片。');
    const input = inputs[0];
    if (input?.files?.length) throw new Error('X 图片窗口已有选中的文件，请先检查并关闭该窗口。');
    return input && !input.disabled ? input : undefined;
  };
  const messages: Record<PickerStep, string> = {
    'previous-dialog': 'X 页面仍有弹窗，请先关闭弹窗。',
    toolbar: 'X 正文工具栏尚未就绪。',
    menu: '未找到“插入”菜单中的媒体选项。',
    picker: lexical ? 'X 正文图片入口未准备好，请检查草稿页是否加载完成。' : 'X 正文图片选择窗口未准备好。',
  };
  let clickedAt = 0;
  try {
    for (;;) {
      if (location.hostname !== 'x.com' || location.pathname !== '/compose/articles/edit/' + id || !editor.isConnected) {
        throw new Error('MXP_PAGE_CHANGED: 浏览器已离开本次草稿或编辑器已重建，未提交图片。');
      }
      // Each transition checks its new target immediately. A missing target
      // gets one check per second, including a last check at the deadline.
      if (status.step === 'previous-dialog' && !hasDialog() && !hasMenu()) {
        editor.focus();
        if (lexical) {
          // Focus and Control+End are set by the save flow. Keep Lexical's
          // own selection instead of imposing a Draft.js DOM range.
          status.method = 'body-input';
          status.step = 'picker';
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        const selection = window.getSelection();
        if (!selection) throw new Error('无法定位 X 正文插入位置。');
        selection.removeAllRanges();
        selection.addRange(range);
        editor.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        status.step = 'toolbar';
        continue;
      }
      if (status.step === 'toolbar' && !hasDialog() && !hasMenu()) {
        const button = insertButton();
        if (button) {
          openedBy = button;
          status.step = 'menu';
          clickedAt = Date.now();
          button.click();
          continue;
        }
      }
      if (status.step === 'menu' && !hasDialog()) {
        const item = mediaItem();
        if (item && available(item)) {
          status.step = 'picker';
          clickedAt = Date.now();
          item.click();
          continue;
        }
      }
      if (status.step === 'picker') {
        const input = lexical ? (!hasDialog() && !hasMenu() ? directInput() : undefined) : bodyInput();
        if (input) return input;
      }
      const now = Date.now();
      if (now >= deadline) throw new Error('已等待 60 秒，' + messages[status.step]);
      // A dropped click leaves no menu or sheet. Reopen once inside the same
      // budget, only before handoff and never over an open or disabled sheet.
      if (!lexical && (status.step === 'menu' || status.step === 'picker') && !status.retries &&
          now - clickedAt >= 15_000 && !hasMenu() && !hasDialog()) {
        status.retries++;
        status.step = 'previous-dialog';
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - now)));
    }
  } finally {
    status.elapsedMs = Date.now() - started;
  }
}
