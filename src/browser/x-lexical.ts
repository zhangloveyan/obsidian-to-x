import type { DraftSnapshot } from './x-protocol';

interface RawBody {
  blocks: Array<{ type: string; text: string; entity_ranges: Array<{ key: number }> }>;
  entity_map: Array<{ key: string; value: { type: string; data: { markdown?: string; media_items?: Array<{ media_id: string }> } } }>;
}
interface Fragment {
  __id?: string;
  rest_id?: string;
  lifecycle_state?: { lifecycle?: string };
  title?: string | null;
  content_state?: RawBody | null;
  media_entities?: Array<{ media_id: string }> | null;
  cover_media_results?: { result?: { media_id?: string; __typename?: string; media_info?: { __typename?: string } } } | null;
}
interface Hook {
  next?: Hook;
  memoizedState?: { snapshot?: { data?: Fragment }; contentState?: RawBody; title?: string; mediaEntities?: unknown[] };
}
interface ArticleFiber {
  return?: ArticleFiber;
  alternate?: ArticleFiber;
  stateNode?: { current?: ArticleFiber };
  memoizedProps?: {
    article?: { __id?: string; reader?: { __id?: string } };
    articleEntityId?: string;
    contentState?: RawBody;
    onInsertMediaFiles?: unknown;
  };
  memoizedState?: Hook;
}
interface LiveNode {
  type: string;
  text?: string;
  start?: number;
  listType?: string;
  children?: LiveNode[];
  embed?: { kind?: string; mediaIds?: string[] };
}
export type RenderedMarkdown =
  | { kind: 'table'; rows: string[][] }
  | { kind: 'code'; text: string }
  | { kind: 'embed' };
interface LexicalEditor {
  getEditorState(): { toJSON(): { root: LiveNode } };
}

/** Standalone page reader. No hook indices, event callbacks or localized labels.
 * Only pair the current article's lifecycle and reader fragments. */
export function readLexicalArticle(editor: HTMLElement, id: string, mediaOnly = false, verifySaved = false): Pick<DraftSnapshot, 'content' | 'saved' | 'titleInputs' | 'readIssue' | 'pendingReason' | 'renderedMarkdown'> {
  const titles = [...document.querySelectorAll<HTMLTextAreaElement>('main textarea[data-article-part="title"]')];
  const titleInputs = titles.map(field => field.value);
  const pending = { content: null, saved: null, titleInputs };
  const own = (prefix: string) => {
    const key = Object.getOwnPropertyNames(editor).find(name => name.startsWith(prefix));
    return key ? (editor as unknown as Record<string, unknown>)[key] : undefined;
  };
  const lexical = own('__lexicalEditor') as LexicalEditor | undefined;
  let first = own('__reactFiber$') as ArticleFiber | undefined;
  if (!lexical?.getEditorState || !first || titles.length !== 1) return pending;
  let root = first;
  while (root.return) root = root.return;
  if (root.stateNode?.current && root.stateNode.current !== root && first.alternate) first = first.alternate;
  let identity: Fragment | undefined, record: Fragment | undefined, body: RawBody | undefined, hookBody: RawBody | undefined;
  for (let fiber: ArticleFiber | undefined = first, depth = 0; fiber && depth < 180; fiber = fiber.return, depth++) {
    const props = fiber.memoizedProps;
    if (typeof props?.onInsertMediaFiles === 'function') body = props.contentState;
    if (!props?.article || !props.articleEntityId) continue;
    if (props.articleEntityId !== id) throw new Error('MXP_PAGE_CHANGED: X 编辑器已切换到其他文章。');
    const owner = props.article.__id, reader = props.article.reader?.__id;
    if (!owner || !reader) return { ...pending, pendingReason: 'record_pending' };
    for (let hook = fiber.memoizedState, i = 0; hook && i < 128; hook = hook.next, i++) {
      const value = hook.memoizedState, data = value?.snapshot?.data;
      if (data?.__id === owner && data.rest_id && data.lifecycle_state) identity = data;
      if (data?.__id === reader && 'content_state' in data && 'media_entities' in data && 'cover_media_results' in data && 'title' in data) record = data;
      if (value?.contentState && Array.isArray(value.mediaEntities) && typeof value.title === 'string') hookBody = value.contentState;
    }
    break;
  }
  if (!identity || !record) return { ...pending, pendingReason: 'record_pending', readIssue: 'X 已打开编辑器，尚未返回这篇草稿的保存记录。' };
  if (identity.rest_id !== id || identity.lifecycle_state?.lifecycle !== 'Draft') {
    throw new Error('MXP_PAGE_CHANGED: 当前文章不是本次要保存的草稿。');
  }
  const result = record.cover_media_results?.result;
  let cover = result?.media_id;
  if (record.cover_media_results && !cover) {
    // Some readers include only the cover palette. X's /media/ names
    // encode the 64-bit media ID in the first eight bytes (big endian).
    // Accept only this editor's single loaded cover, never a list thumbnail.
    const images = editor.closest('main')?.querySelectorAll<HTMLImageElement>('[data-article-part="cover"] img');
    const image = images?.length === 1 ? images[0] : undefined;
    const name = image?.currentSrc?.match(/^https:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]{15})(?:\.(?:jpe?g|png|webp))?(?:\?[^#]*)?$/i)?.[1];
    if (result?.__typename !== 'ApiMedia' || result.media_info?.__typename !== 'ApiImage' ||
        !image?.complete || !image.naturalWidth || !name) {
      return { ...pending, pendingReason: 'cover_pending', readIssue: 'X 已返回封面，但暂时无法核对封面图片。请等封面显示后重新核验。' };
    }
    const raw = atob(name.replace(/-/g, '+').replace(/_/g, '/') + '=');
    let mediaId = 0n;
    for (let i = 0; i < 8; i++) mediaId = (mediaId << 8n) + BigInt(raw.charCodeAt(i));
    if (!mediaId) return pending;
    cover = mediaId.toString();
  }
  const live = lexical.getEditorState().toJSON().root.children;
  if (!live) return pending;
  const visible = live.flatMap(node => node.embed?.kind === 'media' ? (node.embed.mediaIds ?? []).map(String) : []);
  // An older hook can still contain the initial draft after autosave. Prefer
  // the current editor props when the hook has a different set of photos.
  if (hookBody) {
    const ids = (hookBody.entity_map ?? []).flatMap(e => e.value.type === 'MEDIA'
      ? (e.value.data.media_items ?? []).map(item => String(item.media_id)) : []);
    if (!body || JSON.stringify(ids.sort()) === JSON.stringify([...visible].sort())) body = hookBody;
  }
  // A newly created draft may legitimately have no serialized content yet.
  const empty = (value?: RawBody | null) => !value || (Array.isArray(value.blocks) && !value.entity_map?.length &&
    value.blocks.every(block => block.type === 'unstyled' && block.text === '' && !block.entity_ranges?.length));
  const saved = {
    title: record.title ?? '', cover: cover ? String(cover) : null,
    media: (record.media_entities ?? []).map(m => String(m.media_id)),
    ...(verifySaved && record.content_state?.blocks?.length && record.content_state.entity_map ? { contentState: record.content_state } : {}),
  };
  if (empty(body) && !empty(record.content_state) && !titleInputs[0] && !saved.title && !saved.media.length) return pending;
  if (empty(body) && empty(record.content_state) && !saved.title && !saved.cover && !saved.media.length &&
      !titleInputs[0] && live.length <= 1 && live.every(n => n.type === 'paragraph' && !n.children?.length)) {
    return { saved, titleInputs, content: { blocks: [{ type: 'unstyled', text: '', inline_style_ranges: [], entity_ranges: [] }], entity_map: [] } };
  }
  body ??= record.content_state ?? undefined;
  if (!body?.blocks?.length) return { ...pending, saved, pendingReason: 'body_pending' };
  if (!Array.isArray(body.entity_map)) {
    if (body.entity_map != null || body.blocks.some(block => block.entity_ranges?.length || block.type === 'atomic')) return { ...pending, saved, pendingReason: 'body_pending' };
    body = { ...body, entity_map: [] };
  }
  // During upload the visible editor and serialized article can be one
  // render apart. Do not attribute placeholders or an old snapshot to a file.
  const entities = new Map(body.entity_map.map(item => [String(item.key), item.value]));
  const entity_map = body.entity_map.filter(e => e.value.type === 'MEDIA');
  const blocks = body.blocks.filter(block => block.entity_ranges.some(r => entities.get(String(r.key))?.type === 'MEDIA'));
  const stored = blocks.flatMap(block => block.entity_ranges.flatMap(range =>
    (entities.get(String(range.key))?.data.media_items ?? []).map(item => String(item.media_id))));
  if (JSON.stringify(stored) !== JSON.stringify(visible)) {
    // A partially mounted view can still be catching up. Never reload across
    // a conflict or silently accept a different set of visible media.
    const loading = visible.length < stored.length && visible.every(id => stored.includes(id));
    return { ...pending, saved, ...(loading ? { pendingReason: 'media_pending' as const } : {}),
      readIssue: 'X 编辑器显示的图片与草稿记录尚未一致。' };
  }
  if (mediaOnly) return { titleInputs, saved, content: { blocks, entity_map } };
  // Lexical renders a Markdown entity as either an embed or a native tree.
  // Keep its position relative to the ordinary text, even in adjacent tables.
  const withoutBreaks = (s: string) => s.replace(/[\r\n]/g, '');
  const positions: number[] = [], imagePositions: string[] = [];
  let plain = '';
  for (const block of body.blocks) {
    if (block.type !== 'atomic') { plain += withoutBreaks(block.text); continue; }
    for (const range of block.entity_ranges) {
      const entity = entities.get(String(range.key));
      if (entity?.type === 'MARKDOWN') positions.push(plain.length);
      if (verifySaved && entity?.type === 'MEDIA') {
        imagePositions.push(...(entity.data.media_items ?? []).map(() => plain.length + '/' + positions.length));
      }
    }
  }
  const renderedMarkdown: RenderedMarkdown[] = [], offsets: number[] = [], imageOffsets: string[] = [];
  const textOf = (node: LiveNode, cell = false): string => {
    if (node.type === 'linebreak') return '\n';
    if (node.type === 'tab') return '\t';
    const children = node.children ?? [];
    // A cell starting with "2. " stores its number in the list, outside the text.
    if (cell && node.type === 'list' && node.listType === 'number') {
      return children.map((item, i) => String((node.start ?? 1) + i) + '. ' + textOf(item, true)).join('\n');
    }
    return (node.text ?? '') + children.map(child => textOf(child, cell)).join('');
  };
  let text = '';
  for (const node of live) {
    if (node.embed?.kind === 'media') {
      // Lexical groups list items, so its top-level indices are not block numbers.
      if (verifySaved) imageOffsets.push(...(node.embed.mediaIds ?? []).map(() => text.length + '/' + offsets.length));
      continue;
    }
    if (node.type === 'table') {
      const rows = (node.children ?? []).map(row => (row.children ?? []).map(cell => textOf(cell, true)));
      renderedMarkdown.push({ kind: 'table', rows });
    } else if (node.type === 'code' || node.type === 'code-block') {
      renderedMarkdown.push({ kind: 'code', text: textOf(node) });
    } else if (node.embed) {
      renderedMarkdown.push({ kind: 'embed' });
    } else {
      text += withoutBreaks(textOf(node));
      continue;
    }
    offsets.push(text.length);
  }
  if (text !== plain) return { ...pending, saved, readIssue: 'X 编辑器已加载，显示的正文文字与草稿记录不一致。' };
  if (JSON.stringify(positions) !== JSON.stringify(offsets)) {
    return { ...pending, saved, readIssue: 'X 编辑器已加载，表格或代码块的数量或位置与草稿记录不一致。' };
  }
  if (verifySaved && JSON.stringify(imagePositions) !== JSON.stringify(imageOffsets)) {
    return { ...pending, saved, readIssue: 'X 页面显示的图片位置与已保存正文不一致，请检查草稿后重新核验。' };
  }
  return { titleInputs, saved, content: body, renderedMarkdown };
}
