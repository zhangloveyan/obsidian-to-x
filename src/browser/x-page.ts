import { serializeContent } from '../content/article';
import type { BrowserBridge, MediaAsset, UploadedMedia, XContent } from '../model';
import type { DraftSnapshot } from './x-protocol';
import { markdownIssue, savedContent } from './x-protocol';
import { readLexicalArticle } from './x-lexical';
import { FormattingMismatchError } from './formatting';
import { createArticleDraft } from './article-controls';
import { openBodyPicker, type PickerStatus } from './x-picker';
import { arrangePhotos, type AlbumProps, type PhotoLayout } from './x-album';

interface Character { getEntity(): string | null; getStyle(): { toArray(): string[]; has(value: string): boolean }; }
interface DraftBlock {
  getKey(): string;
  getType(): string;
  getText(): string;
  getCharacterList(): { get(index: number): Character; toArray(): Character[] };
  findEntityRanges(filter: (character: Character) => boolean, callback: (start: number, end: number) => void): void;
  findStyleRanges(filter: (character: Character) => boolean, callback: (start: number, end: number) => void): void;
}
interface DraftContent {
  getBlockMap(): { toArray(): DraftBlock[] };
  getEntity(key: string): { getType(): string; getData(): Record<string, unknown>; getMutability(): string };
}
interface EditorProps extends Partial<AlbumProps> {
  editorState?: { getCurrentContent(): DraftContent };
  onChange?: unknown;
}
interface Fiber {
  return?: Fiber;
  memoizedProps?: EditorProps & { value?: { store?: { getState(): { entities?: { articleEntities?: { entities?: Record<string, SavedArticle> } } } } } };
  stateNode?: { props?: EditorProps; update?: unknown };
}
interface SavedArticle {
  rest_id?: string;
  lifecycle_state?: { lifecycle?: string };
  title?: string;
  cover_media?: { media_id?: string };
  media_entities?: Array<{ media_id: string }>;
  content_state?: { blocks?: { key: string }[] };
}
type InputAsset = Pick<MediaAsset, 'name' | 'mime' | 'base64'>;
interface ObservedMedia extends UploadedMedia { localIdIsFallback: boolean; }
export type PageAction =
  | { kind: 'read'; id?: string; uploadId?: string; verifySaved?: boolean; mediaOnly?: boolean }
  | { kind: 'upload'; id: string; uploadId: string; asset: InputAsset; additional?: InputAsset[]; renderedMarkdown?: DraftSnapshot['renderedMarkdown']; mediaIds?: string[] }
  | { kind: 'arrange'; id: string; layout: PhotoLayout }
  | { kind: 'focus'; id: string }
  | { kind: 'create' }
  | { kind: 'toast'; id: string; warning?: string };

interface PageMemory {
  documentId: string;
  uploads: Record<string, { articleId: string; state: 'submitted' | 'rejected'; files?: File[]; fileIds?: Array<string | null> }>;
}

export class PageChangedError extends Error {
  constructor(message = '浏览器已离开本次草稿，操作已停止。') { super(message); this.name = 'PageChangedError'; }
}

export class PageOperationError extends Error {
  constructor(message: string) { super(message); this.name = 'PageOperationError'; }
}

/** Retained progress no longer belongs to the current article content. */
export class ResumeRejectedError extends Error {
  constructor(message: string) { super(message); this.name = 'ResumeRejectedError'; }
}

/** A reload can hydrate saved metadata before the editor's image blocks. */
export class DraftMediaPendingError extends Error {
  constructor(message: string, readonly state: 'media_pending' | 'binding_pending' | 'metadata_pending' = 'media_pending') {
    super(message);
    this.name = 'DraftMediaPendingError';
  }
}

/** Final verification only. The page store may be ready before Draft.js mounts.
 * Read only the article keyed by the exact edit URL, never a neighbouring draft. */
function readArticleRecord(id: string, candidates: Set<HTMLElement>): SavedArticle | undefined {
  const roots = document.querySelectorAll<HTMLElement>('main, [role="main"], [data-testid="primaryColumn"], #react-root > div, [data-testid="AppTabBar_Home_Link"]');
  for (const node of [...candidates, ...roots].slice(0, 12)) {
    const key = Object.getOwnPropertyNames(node).find(name => name.startsWith('__reactFiber$'));
    if (!key) continue;
    let fiber = (node as unknown as Record<string, Fiber>)[key];
    for (let depth = 0; fiber && depth < 180; depth++, fiber = fiber.return) {
      const record = fiber.memoizedProps?.value?.store?.getState?.()?.entities?.articleEntities?.entities?.[id];
      if (record?.lifecycle_state?.lifecycle === 'Draft' && (!record.rest_id || record.rest_id === id)) return record;
    }
  }
}

/** This function is serialized into the authenticated page. It has no host closures. */
async function pageProgram(action: Exclude<PageAction, { kind: 'create' }>, readLexical: typeof readLexicalArticle, arrange?: typeof arrangePhotos, pick?: typeof openBodyPicker, readRecord?: typeof readArticleRecord): Promise<unknown> {
  if (location.hostname !== 'x.com') throw new Error('MXP_PAGE_CHANGED: 当前页面不是 X，操作已停止。');
  if (/\/(?:i\/flow\/)?login(?:\/|$)/.test(location.pathname)) throw new Error('MXP_PAGE_CHANGED: 请先在 Chrome 中登录 X。');
  const pathId = location.pathname.match(/\/articles\/edit\/(\d+)\/?$/)?.[1] ?? null;
  if ('id' in action && action.id !== undefined && action.id !== pathId) throw new Error('MXP_PAGE_CHANGED: 浏览器已离开本次草稿，操作已停止。');
  if (action.kind === 'toast') {
    const old = document.getElementById('markdown-x-publisher-status');
    old?.remove();
    const note = document.createElement('aside');
    note.id = 'markdown-x-publisher-status';
    note.setAttribute('role', 'status');
    note.popover = 'manual';
    note.textContent = action.warning ?? '草稿已保存并核对，请检查后手动发布。';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '×';
    button.setAttribute('aria-label', '关闭草稿保存提示');
    button.onclick = () => note.remove();
    note.append(button);
    document.body.append(note);
    note.showPopover();
    setTimeout(() => note.remove(), action.warning ? 9000 : 3000);
    return true;
  }
  const editableSelector = '[contenteditable="true"]';
  const dialogSelector = '[role="dialog"], [data-testid="sheetDialog"]';
  const marked = new Set<HTMLElement>();
  for (const marker of document.querySelectorAll<HTMLElement>('[data-contents="true"], .public-DraftEditor-content, [data-testid="composer"]')) {
    const editable = marker.closest<HTMLElement>(editableSelector);
    if (editable) marked.add(editable);
  }
  const candidates = new Set([...marked, ...document.querySelectorAll<HTMLElement>(`main ${editableSelector}`)]);
  const editors: Array<{ node: HTMLElement; content: DraftContent; saved?: SavedArticle; album?: AlbumProps }> = [];
  const lexicalNodes: HTMLElement[] = [];
  let candidatesWithFiber = 0;
  for (const node of candidates) {
    if (!pathId || node.closest(dialogSelector)) continue;
    if (node.getAttribute('data-article-part') === 'body' && node.getAttribute('data-lexical-editor') === 'true' && node.closest('main')) {
      lexicalNodes.push(node);
      continue;
    }
    // Older layouts can mount the original data-contents editor outside main.
    if (!node.closest('main') && !node.querySelector('[data-contents="true"]')) continue;
    const key = Object.getOwnPropertyNames(node).find(name => name.startsWith('__reactFiber$'));
    if (!key) continue;
    candidatesWithFiber++;
    const fiber = (node as unknown as Record<string, Fiber>)[key];
    let content: DraftContent | undefined;
    let liveContent: DraftContent | undefined;
    let saved: SavedArticle | undefined;
    let album: AlbumProps | undefined;
    for (let current = fiber, depth = 0; current && depth < 180; current = current.return, depth++) {
      const props = current.stateNode?.props ?? current.memoizedProps;
      if (!album && Array.isArray(props?.allMedia) && props.mediaEntityKeyToFilesMap && props.mediaIdToLocalMediaIdMap &&
          typeof props.setMediaEntityKeyToFilesMap === 'function' && typeof props.setMediaIdToLocalMediaIdMap === 'function' &&
          typeof props.setPrevMediaEntityKeys === 'function' && Array.isArray(props.prevMediaEntityKeys)) album = props as AlbumProps;
      const state = current.stateNode?.props?.editorState ?? current.memoizedProps?.editorState;
      if (!liveContent && current.stateNode?.update && typeof state?.getCurrentContent === 'function' && typeof props?.onChange === 'function') {
        liveContent = state.getCurrentContent();
      }
      if (!content && typeof state?.getCurrentContent === 'function') {
        const candidate = state.getCurrentContent();
        if (typeof candidate?.getBlockMap === 'function') content = candidate;
      }
      saved ??= current.memoizedProps?.value?.store?.getState?.()?.entities?.articleEntities?.entities?.[pathId];
    }
    if (content) editors.push({ node, content: liveContent ?? content, saved, album: liveContent ? album : undefined });
  }
  // Generic Draft.js markers and a shared store cannot distinguish two editors.
  const editorCount = lexicalNodes.length + editors.length;
  const only = editorCount === 1 ? editors[0] : undefined;
  const lexicalNode = editorCount === 1 ? lexicalNodes[0] : undefined;
  const mediaOnly = action.kind === 'read' ? action.mediaOnly === true : action.kind === 'upload' && !!action.mediaIds;
  const lexical = lexicalNode && pathId ? readLexical(lexicalNode, pathId, mediaOnly, action.kind === 'read' && !!action.verifySaved) : undefined;
  const resolved = only && (marked.has(only.node) || only.saved) ? only : undefined;
  const editor = lexicalNode ?? resolved?.node, content = resolved?.content;
  let saved = resolved?.saved;
  if (pathId && !lexicalNodes.length) {
    saved ??= readRecord?.(pathId, candidates);
    if (saved?.rest_id && saved.rest_id !== pathId || saved?.lifecycle_state?.lifecycle && saved.lifecycle_state.lifecycle !== 'Draft') {
      throw new Error('MXP_PAGE_CHANGED: 当前页面已不再是本次草稿。');
    }
  }
  const album = resolved?.album;
  if (action.kind === 'focus') {
    if (!editor || (!content && !lexical?.content)) throw new Error('X 文章编辑器尚未准备好。');
    editor.focus();
    return true;
  }
  const scope = globalThis as typeof globalThis & { __markdownXPublisherMedia?: PageMemory };
  const memory = scope.__markdownXPublisherMedia ??= { documentId: crypto.randomUUID(), uploads: Object.create(null) as PageMemory['uploads'] };
  if (action.kind === 'upload') {
    const previous = memory.uploads[action.uploadId];
    if (previous) {
      if (previous.articleId !== action.id) throw new Error('MXP_RESUME_MISMATCH: 上传标识属于另一篇草稿。');
      return { state: previous.state };
    }
    const picker: PickerStatus = { step: 'previous-dialog', retries: 0, elapsedMs: 0 };
    try {
      if (!editor || (!content && !lexical?.content) || !pick) throw new Error('X 文章编辑器尚未准备好。');
      const assets = [action.asset, ...(action.additional ?? [])];
      if (!action.uploadId || assets.length > 4 || assets.some(asset => !asset.name || !asset.mime.startsWith('image/') || !asset.base64)) throw new Error('图片上传参数无效。');
      if (assets.length > 1 && !album) return { state: 'not-submitted', singleOnly: true };
      const assertDraft = (): void => {
        if (location.hostname !== 'x.com' || location.pathname !== `/compose/articles/edit/${action.id}` || !editor.isConnected) {
          throw new Error('MXP_PAGE_CHANGED: 浏览器已离开本次草稿或编辑器已重建，未提交图片。');
        }
      };
      const input = await pick(editor, action.id, picker);
      const accepted = input.accept.split(',').map(value => value.trim().toLowerCase());
      if (assets.length > 1 && !input.multiple) return { state: 'not-submitted', singleOnly: true, picker, reason: '请关闭 X 图片选择窗口，再继续逐张上传。' };
      const transfer = new DataTransfer();
      const files = assets.map(asset => {
        if (!accepted.includes(asset.mime.toLowerCase()) && !accepted.includes('image/*')) throw new Error('X 正文媒体窗口不接受此图片格式。');
        const decoded = atob(asset.base64);
        const bytes = new Uint8Array(decoded.length);
        for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
        const file = new File([bytes], asset.name, { type: asset.mime });
        transfer.items.add(file);
        return file;
      });
      assertDraft();
      if (lexical) {
        const current = readLexical(editor, action.id, mediaOnly);
        if (!current.content || input.parentElement !== editor.parentElement || !input.multiple || input.closest('[inert], [aria-disabled="true"]')) {
          throw new Error(current.readIssue ?? 'X 正文图片入口已变化，未提交图片。');
        }
        if (action.mediaIds) {
          const ids = (current.content as XContent).entity_map.flatMap(entry =>
            (entry.value.data.media_items as Array<{media_id: string}>).map(item => String(item.media_id)));
          const expected = [...action.mediaIds].sort();
          if (!current.saved || JSON.stringify(ids.sort()) !== JSON.stringify(expected) ||
              JSON.stringify([...current.saved.media].sort()) !== JSON.stringify(expected)) {
            throw new Error('提交前草稿中的图片发生变化，未提交图片。');
          }
        } else if (JSON.stringify(current.renderedMarkdown ?? []) !== JSON.stringify(action.renderedMarkdown ?? [])) {
          throw new Error('表格或代码块在上传前发生变化，未提交图片。');
        }
      }
      if (!input.isConnected || input.disabled || input.files?.length) throw new Error('X 图片选择窗口已变化，请检查并关闭该窗口。');
      if (memory.uploads[action.uploadId]) return { state: memory.uploads[action.uploadId]!.state };
      // Record before dispatch: a listener can schedule an upload and then fail.
      // Submitted means handed to the input; saved-media checks prove success.
      const entry: PageMemory['uploads'][string] = { articleId: action.id, state: 'submitted', files: files.length > 1 ? files : undefined };
      memory.uploads[action.uploadId] = entry;
      try {
        input.files = transfer.files;
        input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch { entry.state = 'rejected'; }
      return { state: entry.state, picker };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason.startsWith('MXP_PAGE_CHANGED:')) throw error;
      // Only the page can prove that no event was dispatched. A lost bridge
      // response remains uncertain and must never trigger automatic re-upload.
      const submitted = memory.uploads[action.uploadId];
      return submitted ? { state: submitted.state } : { state: 'not-submitted', reason, picker };
    }
  }
  const entity_map: Array<{ key: string; value: { type: string; mutability: string; data: Record<string, unknown> } }> = [];
  const seen = new Set<string>();
  const blocks = content?.getBlockMap().toArray().map(block => {
    const entity_ranges: Array<{ key: string; offset: number; length: number }> = [];
    const inline_style_ranges: Array<{ style: string; offset: number; length: number }> = [];
    block.findEntityRanges(character => character.getEntity() !== null, (start, end) => {
      const key = block.getCharacterList().get(start).getEntity();
      if (key === null || !content) return;
      entity_ranges.push({ key, offset: start, length: end - start });
      if (!seen.has(key)) {
        const entity = content.getEntity(key);
        entity_map.push({ key, value: { type: entity.getType(), mutability: entity.getMutability(), data: entity.getData() } });
        seen.add(key);
      }
    });
    const styles = new Set(block.getCharacterList().toArray().flatMap(character => character.getStyle().toArray()));
    for (const style of styles) block.findStyleRanges(character => character.getStyle().has(style), (start, end) => inline_style_ranges.push({ style, offset: start, length: end - start }));
    return { key: block.getKey(), type: block.getType(), text: block.getText(), data: {}, entity_ranges, inline_style_ranges };
  });
  if (action.kind === 'arrange') {
    if (!editor || !content || !album || !arrange || action.layout.documentId !== memory.documentId) throw new Error('图片排版前编辑器发生变化，请继续核对草稿。');
    // X regenerates emoji decoration keys even when the text stays identical.
    // Preserve all characters, styles, links, Markdown and media in the guard.
    const snapshotKey = (value: XContent) => {
      const emoji = new Set(value.entity_map.filter(e => e.value.type === 'TWEMOJI').map(e => String(e.key)));
      const normalized = {
        blocks: value.blocks.map(block => block.type === 'atomic' ? block : {
          ...block, entity_ranges: block.entity_ranges.filter(range => !emoji.has(String(range.key))),
        }),
        entity_map: value.entity_map.filter(e => !emoji.has(String(e.key))),
      };
      return JSON.stringify(normalized, (_key, item: unknown) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const record = item as Record<string, unknown>;
        return Object.fromEntries(Object.keys(record).sort().map(name => [name, record[name]]));
      });
    };
    if (snapshotKey({ blocks, entity_map } as unknown as XContent) !== snapshotKey(action.layout.before)) throw new Error('图片排版前正文发生变化，已暂停保存。');
    return arrange(editor, action.id, action.layout, content);
  }
  const entry = action.uploadId ? memory.uploads[action.uploadId] : undefined;
  if (album && entry?.articleId === pathId && entry.files) {
    // The X editor may prepend a later album or finish its files out of order.
    // Match the actual submitted handles, never the position of a media item.
    const originals = album.allMedia.filter(item => item.uploadId && !item.uploading && !item.uploadFailed);
    const fileIds: Array<string | null> = [];
    for (const file of entry.files) {
      const matches = originals.filter(item => item.originalMediaFile?.fileHandle === file);
      if (!matches.length) {
        // Some pickers wrap File objects. Compare the bytes of plausible
        // matches, even if the user has several equally sized files.
        const candidates = originals.filter(item => {
          const other = item.originalMediaFile?.fileHandle;
          return other?.name === file.name && other.size === file.size && other.type === file.type;
        });
        if (candidates.length) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          for (const candidate of candidates) {
            const other = new Uint8Array(await candidate.originalMediaFile!.fileHandle!.arrayBuffer());
            if (bytes.every((byte, index) => byte === other[index])) matches.push(candidate);
          }
        }
      }
      fileIds.push(matches.length === 1 ? String(matches[0]!.uploadId) : null);
    }
    entry.fileIds = fileIds;
    if (entry.fileIds.every(Boolean)) delete entry.files;
  }
  const previewsReady = album && entity_map.filter(e => e.value.type === 'MEDIA').every(({ key, value }) => {
    const items = value.data.mediaItems as Array<{ mediaId: string }> | undefined;
    const files = album.mediaEntityKeyToFilesMap[key];
    return items?.length && files?.length === items.length && items.every(({ mediaId }, i) => {
      const local = album.mediaIdToLocalMediaIdMap[mediaId];
      return local != null && files[i] && album.allMedia.some(m => String(m.id) === String(local) &&
        !m.uploading && !m.uploadFailed && m.originalMediaFile?.fileHandle === files[i]);
    });
  });
  return {
    url: location.href, id: pathId, documentId: memory.documentId,
    batchSupported: !!album && !!saved?.content_state?.blocks, previewsReady,
    ...(action.uploadId ? { upload: entry?.articleId === pathId ? { state: entry.state, fileIds: entry.fileIds } : { state: 'missing' as const } } : {}),
    editorKind: lexical ? 'lexical' : content ? 'draft-js' : undefined,
    ...(lexical?.readIssue ? { readIssue: lexical.readIssue } : {}),
    ...(lexical?.pendingReason ? { pendingReason: lexical.pendingReason } : {}),
    ...(lexical?.renderedMarkdown ? { renderedMarkdown: lexical.renderedMarkdown } : {}),
    content: blocks ? { blocks, entity_map } : lexical?.content ?? null,
    editorProbe: {
      candidates: candidates.size, candidatesWithFiber: candidatesWithFiber + lexicalNodes.length, draftEditors: editorCount,
      hasEditableContent: [...candidates].some(node => Boolean(node.textContent || node.querySelector('img,video'))),
    },
    titleInputs: lexical?.titleInputs ?? [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')].map(input => input.value),
    saved: saved ? {
      title: saved.title ?? '', cover: saved.cover_media?.media_id ? String(saved.cover_media.media_id) : null,
      media: (saved.media_entities ?? []).map(media => String(media.media_id)),
      ...(readRecord && !content && saved.lifecycle_state?.lifecycle === 'Draft' ? { contentState: saved.content_state } : {}),
    } : lexical?.saved ?? null,
  } satisfies DraftSnapshot;
}

export async function runPage<T>(bridge: BrowserBridge, action: PageAction, timeoutMs?: number): Promise<T> {
  try {
    if (action.kind === 'create') return await bridge.evaluate<T>(`(${createArticleDraft.toString()})()`);
    const helpers = [readLexicalArticle.toString(), action.kind === 'arrange' ? arrangePhotos.toString() : 'undefined',
      action.kind === 'upload' ? openBodyPicker.toString() : 'undefined',
      action.kind === 'read' && action.verifySaved && action.id ? readArticleRecord.toString() : 'undefined'];
    const program = `(action => (${pageProgram.toString()})(action, ${helpers.join(', ')}))`;
    const value = await bridge.evaluate<T>(`${program}(${JSON.stringify(action)})`, timeoutMs);
    if (action.kind === 'read') {
      const view = value as DraftSnapshot;
      if (view?.editorKind === 'lexical' && view.content && !action.mediaOnly) {
        view.content = savedContent(view.content);
        if (view.renderedMarkdown?.length) {
          view.readIssue = markdownIssue(view.content as XContent, view.renderedMarkdown);
          if (view.readIssue) view.content = null;
        }
      }
    }
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const marker = 'MXP_PAGE_CHANGED:';
    const offset = message.indexOf(marker);
    if (offset >= 0) throw new PageChangedError(message.slice(offset + marker.length).trim());
    const resume = message.indexOf('MXP_RESUME_MISMATCH:');
    if (resume >= 0) throw new ResumeRejectedError(message.slice(resume + 'MXP_RESUME_MISMATCH:'.length).trim());
    const ambiguous = message.indexOf('MXP_CREATE_AMBIGUOUS:');
    if (ambiguous >= 0) throw new PageOperationError(message.slice(ambiguous + 'MXP_CREATE_AMBIGUOUS:'.length).split('\n')[0]!.trim());
    if (/\b(?:ReferenceError|SyntaxError|TypeError):/.test(message)) throw new PageOperationError(message);
    throw error;
  }
}

export async function waitFor<T>(label: string, probe: () => Promise<T | null>, timeout = 30_000, interval = 600): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown = '页面尚未准备好';
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result !== null) return result;
    } catch (error) {
      if (error instanceof PageChangedError || error instanceof PageOperationError || error instanceof ResumeRejectedError) throw error;
      last = error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now()))));
  }
  if (last instanceof FormattingMismatchError) throw last;
  throw new Error(`${label}超时：${last instanceof Error ? last.message : String(last)}`);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式无效。`);
  return value as Record<string, unknown>;
}

function identifier(value: unknown, label: string): string {
  if ((typeof value !== 'string' && typeof value !== 'number') || !String(value)) throw new Error(`${label}缺失。`);
  return String(value);
}

function observedMedia(entityKey: string, item: Record<string, unknown>): ObservedMedia {
  const localId = item.localMediaId ?? item.local_media_id;
  const category = item.mediaCategory ?? item.media_category;
  const missingLocalId = localId === undefined || localId === null || localId === '';
  return {
    id: identifier(item.mediaId ?? item.media_id, '图片上传 ID'),
    localId: missingLocalId ? '' : identifier(localId, '图片本地标识'),
    localIdIsFallback: missingLocalId,
    category: category === undefined || category === null || category === '' ? '' : identifier(category, '图片媒体类别'),
    entityKey,
  };
}

/** Only our freshly uploaded images and empty caret paragraphs may be checkpointed. */
function imageDraft(content: unknown): ObservedMedia[] {
  const draft = record(content, '图片草稿');
  if (!Array.isArray(draft.blocks) || !Array.isArray(draft.entity_map)) throw new Error('图片草稿缺少段落或实体。');
  const entities = new Map<string, Record<string, unknown>>();
  for (const value of draft.entity_map) {
    const entry = record(value, '图片实体');
    const key = identifier(entry.key, '图片实体键');
    if (entities.has(key)) throw new Error('图片实体键重复。');
    entities.set(key, record(entry.value, '图片实体内容'));
  }
  const result: ObservedMedia[] = [];
  const referenced = new Set<string>();
  for (const value of draft.blocks) {
    const block = record(value, '图片段落');
    if (!Array.isArray(block.entity_ranges) || !Array.isArray(block.inline_style_ranges)) throw new Error('图片段落范围缺失。');
    if (block.type === 'unstyled' && block.text === '' && !block.entity_ranges.length && !block.inline_style_ranges.length) continue;
    if (block.type !== 'atomic' || block.text !== ' ' || block.entity_ranges.length !== 1 || block.inline_style_ranges.length) throw new Error('图片检查点中出现非图片正文，已停止以保护编辑内容。');
    const range = record(block.entity_ranges[0], '图片引用');
    if (range.offset !== 0 || range.length !== 1) throw new Error('图片引用范围无效。');
    const key = identifier(range.key, '图片引用键');
    const entity = entities.get(key);
    if (!entity || entity.type !== 'MEDIA' || referenced.has(key)) throw new Error('图片检查点包含缺失、重复或非图片实体。');
    referenced.add(key);
    const data = record(entity.data, '图片数据');
    const items = data.mediaItems ?? data.media_items;
    if (!Array.isArray(items) || items.length !== 1) throw new Error('每个上传图片实体必须对应一张图片。');
    const item = record(items[0], '图片媒体数据');
    result.push(observedMedia(key, item));
  }
  if (referenced.size !== entities.size) throw new Error('图片草稿包含未引用的实体。');
  return result;
}

function matchImages(previous: Map<string, UploadedMedia>, current: ObservedMedia[], sameDocument: boolean): { media: Map<string, UploadedMedia>; order: string[] } {
  if (previous.size !== current.length) {
    const message = `图片数量不一致：预期 ${previous.size} 张，编辑器 ${current.length} 张。`;
    if (current.length < previous.size) throw new DraftMediaPendingError(message);
    throw new Error(message);
  }
  const entries = [...previous.entries()];
  const media = new Map<string, UploadedMedia>();
  const order: string[] = [];
  for (const image of current) {
    const matches = (field: 'id' | 'localId' | 'entityKey') => {
      const value = image[field];
      const trusted = (media: UploadedMedia) => field !== 'localId' || (media as Partial<ObservedMedia>).localIdIsFallback !== true;
      if (!value || !trusted(image) || current.filter(other => trusted(other) && other[field] === value).length !== 1) return [];
      const found = entries.filter(([, earlier]) => trusted(earlier) && earlier[field] === value);
      return found.length === 1 ? found : [];
    };
    // Draft entity keys identify an upload only within the current document.
    // Reload regenerates them, so matching by their order or value is unsafe.
    const entity = sameDocument ? matches('entityKey')[0] : undefined;
    const local = matches('localId')[0];
    const stableId = matches('id')[0];
    if (new Set([entity, local, stableId].flatMap(match => match ? [match[0]] : [])).size > 1) throw new Error('图片实体、本地标识与媒体 ID 指向不同来源，已停止保存。');
    const source = (entity ?? local ?? stableId)?.[0];
    if (!source || media.has(source)) throw new Error('刷新前后无法唯一对应图片来源（本地标识及媒体 ID 已变化或重复），已停止保存。');
    const earlier = previous.get(source)!;
    if (earlier.category && image.category && earlier.category !== image.category) throw new Error('刷新前后图片媒体类别不一致。');
    // Hydration may omit metadata already observed on this exact native image.
    const localId = image.localIdIsFallback ? ((earlier as Partial<ObservedMedia>).localIdIsFallback ? '' : earlier.localId) : image.localId;
    const category = image.category || earlier.category;
    if (!localId || !category) throw new DraftMediaPendingError('图片的真实本地标识或媒体类别尚未完整加载。', 'metadata_pending');
    media.set(source, { ...image, localId, category, localIdIsFallback: false } as ObservedMedia);
    order.push(source);
  }
  return { media, order };
}

export interface ImageCheckpoint { content: XContent; media: Map<string, UploadedMedia>; order: string[]; }

export function createImageCheckpoint(content: unknown, uploaded: Map<string, UploadedMedia>): ImageCheckpoint {
  const matched = matchImages(uploaded, imageDraft(content), true);
  const blocks = matched.order.map(source => ({ type: 'image' as const, source, alt: '' }));
  return { ...matched, content: serializeContent(blocks, matched.media) };
}

export function verifyImageCheckpoint(snapshot: DraftSnapshot, checkpoint: ImageCheckpoint): Map<string, UploadedMedia> {
  const matched = matchImages(checkpoint.media, imageDraft(snapshot.content), false);
  if (matched.order.some((source, index) => source !== checkpoint.order[index])) throw new Error('刷新后的图片顺序与上传检查点不一致。');
  const bound = [...matched.media.values()].filter(image => snapshot.saved?.media.includes(image.id)).length;
  if (bound !== checkpoint.media.size) throw new Error(`图片未完整保存：预期 ${checkpoint.media.size} 张，页面 ${matched.media.size} 张，已保存 ${bound} 张。`);
  return matched.media;
}

/** Reconcile the current editor and saved bindings, including after a reload. */
export function verifyInjectedMedia(snapshot: DraftSnapshot, uploaded: Array<UploadedMedia & { source: string }>): Map<string, UploadedMedia> {
  const content = record(snapshot.content, '已保存正文');
  if (!Array.isArray(content.blocks) || !Array.isArray(content.entity_map)) throw new Error('已保存正文缺少段落或实体。');
  const entities = content.entity_map.filter(value => record(record(value, '实体项').value, '实体').type === 'MEDIA');
  const keys = new Set(entities.map(value => identifier(record(value, '实体项').key, '图片实体键')));
  const blocks = content.blocks.filter(value => {
    const block = record(value, '段落');
    if (!Array.isArray(block.entity_ranges)) throw new Error('段落实体范围缺失。');
    return block.type === 'atomic' && block.entity_ranges.some(value => keys.has(identifier(record(value, '实体范围').key, '实体键')));
  });
  if (snapshot.editorKind === 'lexical' || uploaded.some(image => image.serverOnly)) {
    // X can swap editors on reload. Local IDs and entity keys do not survive
    // that boundary. Match the upload, the live reference and the saved binding.
    const bound = new Map<string, UploadedMedia>();
    const byId = new Map(uploaded.map(item => [item.id, item]));
    if (byId.size !== uploaded.length || new Set(uploaded.map(image => image.source)).size !== uploaded.length ||
        uploaded.some(image => !image.id || !image.source || !image.category)) {
      throw new Error('已上传图片的来源、编号或类别缺失或重复，无法安全排版。');
    }
    const referenced = blocks.flatMap(block => (record(block, '段落').entity_ranges as unknown[]).map(range => String(record(range, '图片引用').key)));
    if (entities.length !== keys.size || referenced.length !== keys.size || new Set(referenced).size !== keys.size || referenced.some(key => !keys.has(key))) {
      throw new Error('草稿中的图片引用不完整或重复。');
    }
    for (const entry of entities) {
      const entity = record(record(entry, '实体项').value, '实体');
      const data = record(entity.data, '图片数据');
      const items = data.media_items ?? data.mediaItems;
      if (!Array.isArray(items) || !items.length) throw new DraftMediaPendingError('图片信息尚未加载。');
      for (const item of items) {
        const raw = record(item, '图片媒体数据');
        if (!(raw.mediaId ?? raw.media_id)) throw new DraftMediaPendingError('X 尚未返回图片编号，请稍后重试排版。', 'metadata_pending');
        const image = observedMedia('', raw);
        const previous = byId.get(image.id);
        if (!previous || (image.category && image.category !== previous.category) || bound.has(previous.source)) {
          throw new Error('无法唯一对应已上传图片和草稿中的图片，已暂停排版。');
        }
        bound.set(previous.source, { id: image.id, category: previous.category, localId: '', serverOnly: true });
      }
    }
    const saved = snapshot.saved?.media ?? [];
    if (new Set(saved).size !== saved.length || saved.some(id => !byId.has(id))) throw new Error('已保存的图片数量或编号与上传记录不一致。');
    if (bound.size !== uploaded.length) throw new DraftMediaPendingError('正文图片尚未全部加载。');
    if (saved.length !== bound.size) throw new DraftMediaPendingError('图片尚未完整绑定到已保存的文章。', 'binding_pending');
    return bound;
  }
  const previous = new Map(uploaded.map((image, index) => [String(index), image]));
  const matched = matchImages(previous, imageDraft({ blocks, entity_map: entities }), false);
  const saved = snapshot.saved?.media ?? [];
  if (saved.length > uploaded.length || new Set(saved).size !== saved.length) throw new Error('已保存的图片数量与上传记录不一致。');
  // A saved record can lag behind an ID change on a known native image.
  // An unrelated ID, however, might be an edit made in the current draft.
  const knownIds = new Set([...uploaded, ...matched.media.values()].map(image => image.id));
  if (saved.some(id => !knownIds.has(id))) throw new Error('已保存的图片编号与上传记录不一致。');
  if ([...matched.media.values()].some(image => !saved.includes(image.id))) throw new DraftMediaPendingError('图片尚未完整绑定到已保存的文章，已停止后续写入。', 'binding_pending');
  const media = new Map<string, UploadedMedia>();
  for (const [key, image] of matched.media) media.set(uploaded[Number(key)]!.source, image);
  return media;
}

export { openArticleList } from './article-tabs';
