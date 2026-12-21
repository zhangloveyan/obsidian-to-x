import type { XContent } from '../model';

type LocalId = number | string;
export interface AlbumProps {
  allMedia: Array<{
    id: LocalId;
    uploadId?: string;
    uploading?: boolean;
    uploadFailed?: boolean;
    originalMediaFile?: { fileHandle?: File };
  }>;
  mediaEntityKeyToFilesMap: Record<string, File[]>;
  mediaIdToLocalMediaIdMap: Record<string, LocalId>;
  prevMediaEntityKeys: string[];
  setMediaEntityKeyToFilesMap(files: Record<string, File[]>): void;
  setMediaIdToLocalMediaIdMap(ids: Record<string, LocalId>): void;
  setPrevMediaEntityKeys(keys: string[]): void;
}

export interface PhotoLayout {
  documentId: string;
  before: XContent;
  // Null consumes an existing non-photo block, including MARKDOWN entities.
  positions: Array<string | null>;
}

interface MediaItem { mediaId: string; localMediaId: LocalId; mediaCategory: string; }
interface Character {
  getEntity(): string | null;
  getStyle(): { toArray(): string[] };
  set(key: 'entity', value: string): Character;
}
interface Block {
  getKey(): string;
  getType(): string;
  getText(): string;
  getEntityAt(index: number): string | null;
  getDepth?(): number;
  getCharacterList(): { map(fn: (character: Character) => Character): unknown; toArray(): Character[] };
  merge(values: object): Block;
}
interface BlockMap {
  clear(): BlockMap;
  withMutations(fn: (map: BlockMap) => void): BlockMap;
  set(key: string, value: Block): void;
}
interface Content {
  getBlocksAsArray(): Block[];
  getBlockMap(): BlockMap;
  getEntity(key: string): { getType(): string; getData(): { mediaItems?: MediaItem[] } };
  createEntity(type: string, mutability: string, data: object): Content;
  getLastCreatedEntityKey(): string;
  mergeEntityData(key: string, data: object): Content;
  merge(values: object): Content;
}
interface State {
  getCurrentContent(): Content;
  getSelection(): { merge(values: object): object };
  constructor: {
    push(state: State, content: Content, type: string): State;
    forceSelection(state: State, selection: object): State;
  };
}
interface SavedBody {
  blocks: Array<{ key: string; type?: string; text?: string; entityRanges?: Array<{ key: number }>; entity_ranges?: Array<{ key: number }> }>;
  entityMap?: SavedEntity[];
  entity_map?: SavedEntity[];
}
interface SavedEntity { key: string; value: { data: { mediaItems?: MediaItem[]; media_items?: Array<{ media_id: string }> } }; }
interface Props extends Partial<AlbumProps> {
  editorState?: State;
  onChange?: (state: State) => void;
  value?: { store?: { getState(): { entities?: { articleEntities?: { entities?: Record<string, {
    lifecycle_state?: { lifecycle?: string };
    content_state?: SavedBody;
    media_entities?: Array<{ media_id: string }>;
  }> } } } } };
}
interface Fiber { return?: Fiber; memoizedProps?: Props; stateNode?: { props?: Props; update?: unknown }; }

/** Serialized into the current draft. Only use completed uploads, never invoke a file picker here. */
export async function arrangePhotos(editor: HTMLElement, id: string, layout: PhotoLayout, initial: unknown): Promise<boolean> {
  const read = () => {
    if (location.hostname !== 'x.com' || location.pathname !== '/compose/articles/edit/' + id || !editor.isConnected) {
      throw new Error('MXP_PAGE_CHANGED: 图片排版时已离开当前草稿。');
    }
    const key = Object.getOwnPropertyNames(editor).find(name => name.startsWith('__reactFiber$'));
    let fiber = key ? (editor as unknown as Record<string, Fiber>)[key] : undefined;
    let props: Props | undefined, album: AlbumProps | undefined, saved: SavedBody | undefined;
    let bound: string[] = [];
    for (let depth = 0; fiber && depth < 180; depth++, fiber = fiber.return) {
      const p = fiber.stateNode?.props ?? fiber.memoizedProps;
      if (!props && fiber.stateNode?.update && p?.onChange && p.editorState?.getCurrentContent) props = p;
      if (!album && p?.mediaEntityKeyToFilesMap && p.setMediaEntityKeyToFilesMap) album = p as AlbumProps;
      const article = fiber.memoizedProps?.value?.store?.getState().entities?.articleEntities?.entities?.[id];
      if (article?.lifecycle_state?.lifecycle === 'Draft') {
        saved = article.content_state;
        bound = (article.media_entities ?? []).map(m => String(m.media_id));
      }
    }
    if (!props?.editorState || !props.onChange || !album || !saved?.blocks) throw new Error('X 草稿编辑器未就绪，已暂停图片排版。');
    return { props, state: props.editorState, content: props.editorState.getCurrentContent(), album, saved, bound };
  };
  const start = read();
  if (start.content !== initial) throw new Error('图片排版前编辑器发生变化，请继续核对草稿。');
  const { album } = start;
  const ids = layout.positions.filter((item): item is string => item !== null);
  const unique = new Set(ids);
  if (ids.length < 2 || ids.length !== unique.size || start.bound.length !== ids.length || !ids.every(item => start.bound.includes(item))) {
    throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 需要排版的图片和草稿中的图片不一致。');
  }
  const words: Block[] = [];
  const photos = new Map<string, Block>();
  const files: Record<string, File[]> = {};
  const locals = { ...album.mediaIdToLocalMediaIdMap };
  let next = start.content;
  for (const block of start.content.getBlocksAsArray()) {
    const key = block.getType() === 'atomic' && block.getEntityAt(0);
    const entity = key && start.content.getEntity(key);
    if (!entity || entity.getType() !== 'MEDIA') { words.push(block); continue; }
    const items = entity.getData().mediaItems;
    if (!items?.length) throw new Error('照片集尚未加载完成。');
    for (const item of items) {
      const mediaId = String(item.mediaId);
      if (!unique.has(mediaId) || photos.has(mediaId)) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 照片集中有重复或未知图片。');
      const matches = album.allMedia.filter(m => String(m.uploadId) === mediaId && !m.uploading && !m.uploadFailed);
      const original = matches[0], file = original?.originalMediaFile?.fileHandle;
      if (matches.length !== 1 || !original || !file?.size) throw new Error('无法关联已上传的原图，已暂停排版以避免重复上传。');
      locals[mediaId] = original.id;
      next = next.createEntity('MEDIA', 'IMMUTABLE', { mediaItems: [{ ...item, localMediaId: original.id }] });
      const newKey = next.getLastCreatedEntityKey();
      next = next.mergeEntityData(newKey, { entityKey: newKey });
      files[newKey] = [file];
      photos.set(mediaId, block.merge({
        key: crypto.randomUUID().slice(0, 8),
        characterList: block.getCharacterList().map(character => character.set('entity', newKey)),
      }));
    }
  }
  let cursor = 0;
  const final = layout.positions.map(mediaId => {
    const block = mediaId === null ? words[cursor++] : photos.get(mediaId);
    if (!block) throw new Error('图片或正文段落缺失，已停止排版。');
    return block;
  });
  const rest = words.slice(cursor);
  if (rest.some(block => block.getType() !== 'unstyled' || block.getText() !== '')) throw new Error('MXP_RESUME_MISMATCH: 排版前正文发生变化。');
  if (final.at(-1)?.getType() === 'atomic' && rest[0]) final.push(rest[0]);
  const keys = (rows: Block[]) => rows.map(block => block.getKey());
  if (new Set(keys(final)).size !== final.length) throw new Error('排版后的段落标识重复。');
  const send = (current: ReturnType<typeof read>, content: Content, rows: Block[]) => {
    const { state, props } = current;
    const anchor = rows.find(block => block.getType() !== 'atomic') ?? rows[0]!;
    const selection = state.getSelection().merge({
      anchorKey: anchor.getKey(), focusKey: anchor.getKey(), anchorOffset: 0, focusOffset: 0, isBackward: false, hasFocus: true,
    });
    const blockMap = content.getBlockMap().clear().withMutations(map => {
      for (const block of rows) map.set(block.getKey(), block);
    });
    const changed = content.merge({ blockMap, selectionBefore: state.getSelection(), selectionAfter: selection });
    const moved = state.constructor.push(state, changed, 'move-block');
    editor.focus();
    props.onChange!(state.constructor.forceSelection(moved, selection));
  };
  // Stage the new keys and original handles in one turn. A subsequent block
  // move is what triggers X's debounced save, even for an image-only article.
  const staged = [...words.slice(0, cursor), ...ids.map(mediaId => photos.get(mediaId)!)];
  if (final.length > cursor + ids.length) staged.push(final.at(-1)!);
  if (staged.every((block, index) => block === final[index])) {
    [staged[cursor], staged[cursor + 1]] = [staged[cursor + 1]!, staged[cursor]!];
  }
  // X rebuilds TWEMOJI entities on every change, including an image-only
  // move. Freeze the real content before dispatch, not Draft's object identity.
  const signature = (b: Block, content: Content) => {
    const entities = new Map<string, unknown>();
    const chars = b.getCharacterList().toArray().map(ch => {
      const key = ch.getEntity();
      if (key != null && !entities.has(key)) {
        const entity = content.getEntity(key);
        const type = entity.getType();
        entities.set(key, type === 'TWEMOJI' && b.getType() !== 'atomic'
          ? null : [key, type, entity.getData()]);
      }
      return [ch.getStyle().toArray().sort(), key == null ? null : entities.get(key)];
    });
    return JSON.stringify([b.getType(), b.getDepth?.(), b.getText(), chars]);
  };
  const expected = new Map(final.map(b => [b.getKey(), signature(b, next)]));
  const entityKeys = ids.map(mediaId => photos.get(mediaId)!.getEntityAt(0)!);
  album.setMediaIdToLocalMediaIdMap(locals);
  album.setPrevMediaEntityKeys(entityKeys);
  album.setMediaEntityKeyToFilesMap(files);
  send(start, next, staged);
  const sleep = () => new Promise<void>(resolve => setTimeout(resolve, 100));
  const linked = (p: AlbumProps) => entityKeys.every(key =>
    p.prevMediaEntityKeys.includes(key) && p.mediaEntityKeyToFilesMap[key]?.[0] === files[key]![0]);
  const matches = (content: Content, order: Block[]) => {
    const rows = content.getBlocksAsArray();
    const count = layout.positions.length;
    return rows.length >= count && rows.every((row, index) => index < count
      ? row.getKey() === order[index]!.getKey() && signature(row, content) === expected.get(row.getKey())
      : row.getType() === 'unstyled' && row.getText() === '');
  };
  const deadline = Date.now() + 3000;
  let moved = false;
  while (Date.now() < deadline) {
    await sleep();
    const current = read();
    if (current.content === initial) continue;
    if (!matches(current.content, staged)) throw new Error('MXP_RELOCATION_UNSTABLE: 图片已上传，排版时检测到正文或图片变化。请先检查 X 草稿。');
    if (!linked(current.album)) continue;
    // Keep the editor's latest decoration objects on the second move.
    const live = new Map(current.content.getBlocksAsArray().map(row => [row.getKey(), row]));
    send(current, current.content, final.map(row => live.get(row.getKey()) ?? row));
    moved = true;
    break;
  }
  if (!moved) throw new Error('MXP_RELOCATION_UNSTABLE: 未能关联原图，已暂停排版。');
  const saveDeadline = Date.now() + 25000;
  while (Date.now() < saveDeadline) {
    await sleep();
    const current = read();
    const { saved, bound } = current;
    if (!linked(current.album)) continue;
    if (saved.blocks.length < layout.positions.length || !saved.blocks.every((b, i) =>
      i < layout.positions.length ? b.key === final[i]!.getKey() : b.type === 'unstyled' && b.text === '')) continue;
    if (!matches(current.content, final)) continue;
    const media = new Map((saved.entityMap ?? saved.entity_map ?? []).map(e => [String(e.key), e.value.data]));
    const savedOK = saved.blocks.every((block, i) => {
      const expected = layout.positions[i];
      const found = (block.entityRanges ?? block.entity_ranges ?? []).flatMap(range => {
        const data = media.get(String(range.key));
        return data?.mediaItems?.map(m => String(m.mediaId)) ?? data?.media_items?.map(m => String(m.media_id)) ?? [];
      });
      return expected ? found.length === 1 && found[0] === expected : found.length === 0;
    });
    if (savedOK && bound.length === ids.length && ids.every(mediaId => bound.includes(mediaId))) return true;
  }
  throw new Error('MXP_RELOCATION_UNSTABLE: 未确认 X 已保存图片顺序。请保持草稿打开，稍后继续核对。');
}
