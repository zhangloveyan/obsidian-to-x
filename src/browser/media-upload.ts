import { createHash, randomUUID } from 'node:crypto';
import type { BrowserBridge, DiagnosticSink, MediaAsset, Progress, UploadedMedia, XContent } from '../model';
import { PageChangedError, ResumeRejectedError, runPage } from './x-page';
import type { PickerStatus } from './x-picker';
import { verifyContent, type DraftSnapshot } from './x-protocol';
import { FormattingMismatchError } from './formatting';

type MediaResult = UploadedMedia & { source: string; localIdIsFallback?: boolean };
interface ObservedMedia {
  serverOnly?: boolean;
  id: string | null;
  localId: string;
  localIdIsFallback: boolean;
  category: string;
  entityKey: string;
}
interface Identity {
  source?: string;
  current: UploadedMedia & { localIdIsFallback: boolean };
  ids: string[];
  localIds: string[];
  entityKeys: Array<{ documentId: string; key: string }>;
}
interface PendingUpload {
  source: string;
  batch?: { sources: string[]; ids: Array<string | null>; documentId?: string };
  uploadId: string;
  before: Identity[];
  candidate?: Identity;
  interrupted: boolean;
}

/** Keep this object for an explicit retry after a browser or upload interruption. */
export interface MediaUploadSession {
  articleId?: string;
  assetsFingerprint?: string;
  body?: XContent;
  confirmed?: Identity[];
  pending?: PendingUpload;
  result?: MediaResult[];
  batched?: boolean;
  singleOnly?: boolean;
  editorKind?: DraftSnapshot['editorKind'];
  /** Once editors change, never match identities by a document-local field. */
  serverOnly?: boolean;
  /** A page-confirmed non-submission, never a lost or rejected response. */
  retryFrom?: number;
  active?: boolean;
}

const TIMEOUT = 60_000;
const INTERVAL = 1000;
const REPORT_INTERVAL = 10_000;

// Leave room for the serialized page program and JSON in the MCP message.
// A single large image still uses the existing single-file transport.
function nextBatch(assets: MediaAsset[], index: number, supported: boolean): MediaAsset[] {
  const first = assets[index]!;
  const batch = [first];
  if (!supported || first.mime === 'image/gif') return batch;
  let size = first.base64.length;
  for (const asset of assets.slice(index + 1, index + 4)) {
    size += asset.base64.length;
    if (asset.mime === 'image/gif' || size > 9 * 1024 * 1024) break;
    batch.push(asset);
  }
  return batch;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('图片快照格式无效，操作已停止。');
  return value as Record<string, unknown>;
}

function identifier(value: unknown): string | null {
  return (typeof value === 'string' || typeof value === 'number') && String(value) !== '' ? String(value) : null;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('图片快照列表缺失，操作已停止。');
  return value;
}

/** Read only serialized editor data; never infer identities from block order. */
function inspect(content: unknown): { body: XContent; media: ObservedMedia[] } {
  const raw = record(content);
  const entries = array(raw.entity_map).map(record);
  const mediaKeys = new Set<string>();
  const allKeys = new Set<string>();
  const media: ObservedMedia[] = [];
  for (const entry of entries) {
    const key = identifier(entry.key);
    if (!key || allKeys.has(key)) throw new Error('图片实体键缺失或重复，操作已停止。');
    allKeys.add(key);
    const entity = record(entry.value);
    if (entity.type !== 'MEDIA') continue;
    mediaKeys.add(key);
    const data = record(entity.data);
    const items = data.mediaItems ?? data.media_items;
    // An empty MEDIA entity still occupies an upload slot, but is not ready.
    const values = items === undefined || items === null || (Array.isArray(items) && items.length === 0) ? [{}] : array(items);
    for (const value of values) {
      const item = record(value);
      const localId = identifier(item.localMediaId ?? item.local_media_id);
      media.push({
        id: identifier(item.mediaId ?? item.media_id),
        localId: localId ?? '', localIdIsFallback: localId === null,
        category: identifier(item.mediaCategory ?? item.media_category) ?? '',
        entityKey: key,
      });
    }
  }
  const referenced = new Set<string>();
  const blocks = array(raw.blocks).filter(value => {
    const block = record(value);
    const ranges = array(block.entity_ranges).map(record);
    const images = ranges.filter(range => mediaKeys.has(String(range.key)));
    if (!images.length) return true;
    if (block.type !== 'atomic' || (block.text !== ' ' && block.text !== '') || images.length !== ranges.length || array(block.inline_style_ranges).length) {
      throw new ResumeRejectedError('图片段落包含无法安全分离的正文，操作已停止。');
    }
    for (const range of images) {
      const key = String(range.key);
      if (referenced.has(key)) throw new Error('图片实体被重复引用，操作已停止。');
      referenced.add(key);
    }
    return false;
  });
  if (referenced.size !== mediaKeys.size) throw new Error('图片包含未引用实体，操作已停止。');
  // Preserve every actual text block, including empty paragraphs in the middle.
  // verifyContent already ignores Draft's trailing empty caret paragraphs.
  if (!blocks.length) blocks.push({ key: 'empty', type: 'unstyled', text: '', data: {}, entity_ranges: [], inline_style_ranges: [] });
  const body = { blocks, entity_map: entries.filter(entry => !mediaKeys.has(String(entry.key))) } as unknown as XContent;
  return { body, media };
}

export function assertPage(snapshot: DraftSnapshot, articleId: string): void {
  let url: URL;
  try { url = new URL(snapshot.url); } catch { throw new PageChangedError(); }
  if (snapshot.id !== articleId || url.hostname !== 'x.com' || url.pathname.match(/\/articles\/edit\/(\d+)\/?$/)?.[1] !== articleId) throw new PageChangedError();
}

/** Check at a continuation, reload or write boundary, never on a media poll.
 * Keep the first import as the edit baseline, even if X simplified its styles. */
export function verifyUploadBody(snapshot: DraftSnapshot, baseline: XContent, original?: XContent): void {
  if (snapshot.readIssue || !snapshot.content) throw new Error(snapshot.readIssue ?? 'X 正文编辑器尚未加载完成。');
  const body = inspect(snapshot.content).body;
  try {
    verifyContent(baseline, body, { phase: 'protect' });
    if (original) verifyContent(original, body, { phase: 'import', renderedMarkdown: snapshot.renderedMarkdown });
  } catch (error) {
    if (error instanceof FormattingMismatchError) throw error;
    const reason = error instanceof Error ? error.message : '';
    throw new ResumeRejectedError('X 草稿正文已变化，已暂停保存以保护当前内容。' + reason);
  }
}

function addUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

/** Missing fields may inherit only from this uniquely matched native identity. */
function knownMetadata(media: ObservedMedia, previous: Identity['current']): ObservedMedia {
  const localId = media.localIdIsFallback ? (previous.localIdIsFallback ? '' : previous.localId) : media.localId;
  return { ...media, localId, localIdIsFallback: !localId, category: media.category || previous.category };
}

function observe(identity: Identity, media: ObservedMedia, documentId: string | undefined): void {
  const known = knownMetadata(media, identity.current);
  if (media.id) {
    identity.current = { id: media.id, localId: known.localId, localIdIsFallback: known.localIdIsFallback, category: known.category, entityKey: media.entityKey };
    addUnique(identity.ids, media.id);
  } else {
    identity.current = { ...identity.current, localId: known.localId, localIdIsFallback: known.localIdIsFallback, category: known.category, entityKey: media.entityKey };
  }
  if (!media.localIdIsFallback) addUnique(identity.localIds, media.localId);
  if (documentId && !identity.entityKeys.some(alias => alias.documentId === documentId && alias.key === media.entityKey)) identity.entityKeys.push({ documentId, key: media.entityKey });
}

function identity(media: ObservedMedia, documentId: string | undefined, source?: string): Identity {
  if (!media.id) throw new Error('图片尚未取得上传 ID。');
  const result: Identity = { source, current: { id: media.id, localId: media.localId, localIdIsFallback: media.localIdIsFallback, category: media.category, entityKey: media.entityKey }, ids: [], localIds: [], entityKeys: [] };
  observe(result, media, documentId);
  return result;
}

function cloneIdentities(values: Identity[]): Identity[] {
  return values.map(value => ({ ...value, current: { ...value.current }, ids: [...value.ids], localIds: [...value.localIds], entityKeys: value.entityKeys.map(alias => ({ ...alias })) }));
}

/** Each matching field must be unique in both complete sets, including aliases. */
function reconcile(previous: Identity[], current: ObservedMedia[], documentId: string | undefined): { matched: Map<Identity, ObservedMedia>; extra: ObservedMedia[] } {
  const matched = new Map<Identity, ObservedMedia>();
  const extra: ObservedMedia[] = [];
  for (const media of current) {
    const candidates = new Set<Identity>();
    const fields: Array<{ value: string | null; current: (image: ObservedMedia) => string | null; previous: (image: Identity) => boolean }> = [
      { value: media.id, current: image => image.id, previous: image => media.id !== null && image.ids.includes(media.id) },
      { value: media.localIdIsFallback ? null : media.localId, current: image => image.localIdIsFallback ? null : image.localId, previous: image => image.localIds.includes(media.localId) },
      { value: documentId ? media.entityKey : null, current: image => image.entityKey, previous: image => image.entityKeys.some(alias => alias.documentId === documentId && alias.key === media.entityKey) },
    ];
    for (const field of fields) {
      if (!field.value || current.filter(image => field.current(image) === field.value).length !== 1) continue;
      const owners = previous.filter(field.previous);
      if (owners.length === 1 && owners[0]) candidates.add(owners[0]);
    }
    if (candidates.size > 1) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 图片身份字段指向不同来源，操作已停止。');
    const owner = candidates.values().next().value as Identity | undefined;
    if (!owner) { extra.push(media); continue; }
    if (matched.has(owner)) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 多张图片对应同一历史身份，操作已停止。');
    if (owner.current.category && media.category && owner.current.category !== media.category) throw new Error('MXP_MEDIA_STATE_UNSTABLE: 图片媒体类别发生变化，操作已停止。');
    matched.set(owner, media);
  }
  if (matched.size !== previous.length) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 旧图片丢失或无法唯一对应，已停止后续上传。');
  return { matched, extra };
}

function counts(snapshot: DraftSnapshot, media: ObservedMedia[]): { observed: number; bound: number; pending: number } {
  return { observed: media.length, bound: media.filter(image => image.id && snapshot.saved?.media.includes(image.id)).length, pending: media.filter(image => !readyMetadata(snapshot, image)).length };
}

function readyMetadata(snapshot: DraftSnapshot, image: ObservedMedia): boolean {
  return Boolean(image.id && image.category && (image.serverOnly || snapshot.editorKind === 'lexical' || (image.localId && !image.localIdIsFallback)));
}

function allReady(snapshot: DraftSnapshot, media: ObservedMedia[]): boolean {
  if ((snapshot.editorKind === 'lexical' || media.some(image => image.serverOnly)) && (new Set(media.map(image => image.id)).size !== media.length ||
      snapshot.saved?.media.length !== media.length)) return false;
  return snapshot.saved !== null && media.every(image => readyMetadata(snapshot, image) && snapshot.saved?.media.includes(image.id!));
}

function remember(matched: Map<Identity, ObservedMedia>, snapshot: DraftSnapshot): Map<ObservedMedia, ObservedMedia> {
  // Unique identity evidence is usable before saved metadata catches up. Binding
  // is still mandatory for confirmation and before the next native upload.
  const known = new Map<ObservedMedia, ObservedMedia>();
  for (const [owner, image] of matched) {
    observe(owner, image, snapshot.documentId);
    known.set(image, knownMetadata(image, owner.current));
  }
  return known;
}

function readySignature(media: ObservedMedia[]): string {
  // Entity keys can be rebuilt while the native media identity remains stable.
  return JSON.stringify(media.map(image => [image.id, image.localIdIsFallback ? null : image.localId, image.category]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function results(session: MediaUploadSession, assets: MediaAsset[]): MediaResult[] {
  return assets.map(asset => {
    const found = session.confirmed?.filter(image => image.source === asset.source);
    if (found?.length !== 1 || !found[0]) throw new Error('已确认图片来源不完整，操作已停止。');
    if ((session.serverOnly || session.editorKind === 'lexical') && found[0].current.id && found[0].current.category) {
      return { source: asset.source, id: found[0].current.id, localId: '', category: found[0].current.category, serverOnly: true };
    }
    if (!found[0].current.localId || found[0].current.localIdIsFallback || !found[0].current.category) throw new Error('MXP_MEDIA_STATE_UNSTABLE: 图片的真实本地标识或媒体类别尚未就绪，不能保存正文。');
    return { source: asset.source, ...found[0].current };
  });
}

async function nextPoll(deadline: number): Promise<boolean> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  await new Promise<void>(resolve => setTimeout(resolve, Math.min(INTERVAL, remaining)));
  return true;
}

async function read(bridge: BrowserBridge, articleId: string, session: MediaUploadSession, uploadId?: string, deadline = Date.now() + TIMEOUT, onUnavailable?: () => void): Promise<{ snapshot: DraftSnapshot; media: ObservedMedia[] }> {
  let issue: string | undefined;
  do {
    let snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: articleId, uploadId, mediaOnly: session.articleId !== undefined });
    assertPage(snapshot, articleId);
    if (snapshot.content !== null && snapshot.content !== undefined) {
      if (session.articleId && session.editorKind !== snapshot.editorKind) {
        if (!session.body || !snapshot.editorKind) throw new ResumeRejectedError('无法核对切换后的 X 正文编辑器，请检查当前草稿。');
        // A media-only poll cannot establish that the new document is safe.
        snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: articleId, uploadId });
        assertPage(snapshot, articleId);
        if (!snapshot.editorKind || !snapshot.saved || snapshot.saved.title || snapshot.saved.cover) throw new Error('X 编辑器已切换，请检查原草稿的标题和封面。');
        verifyUploadBody(snapshot, session.body);
        session.editorKind = snapshot.editorKind;
        session.serverOnly = true;
        session.singleOnly = true;
      }
      const { media } = inspect(snapshot.content);
      // Lexical reindexes entities on every change. Never infer an image
      // identity from that order, even within a single browser document.
      if (session.serverOnly || snapshot.editorKind === 'lexical') {
        for (const item of media) { item.entityKey = ''; item.localId = ''; item.localIdIsFallback = true; item.serverOnly = true; }
      }
      return { snapshot, media };
    }
    issue = snapshot.readIssue ?? issue;
    if (Date.now() < deadline) onUnavailable?.();
  } while (await nextPoll(deadline));
  if (issue) throw new Error(issue + '已暂停上传。');
  throw new Error('MXP_MEDIA_STATE_UNSTABLE: 等待 X 编辑器恢复已满 60 秒，已暂停上传。');
}

/** Capture partial evidence on every poll. Never fill a gap from album order. */
function matchBatch(batch: NonNullable<PendingUpload['batch']>, extra: ObservedMedia[], snapshot: DraftSnapshot): Identity[] | undefined {
  const fileIds = snapshot.upload?.fileIds;
  if (fileIds) {
    if (fileIds.length !== batch.sources.length) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 本组文件数量发生变化。');
    for (const [index, id] of fileIds.entries()) {
      if (!id) continue;
      if (batch.ids[index] && batch.ids[index] !== id) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 同一个文件对应多个图片 ID。');
      batch.ids[index] = id;
    }
  }
  const ids = batch.ids.filter((id): id is string => !!id);
  if (new Set(ids).size !== ids.length) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 本组多张图片对应同一个上传 ID。');
  if (ids.length !== batch.sources.length) {
    if (batch.documentId && snapshot.documentId && batch.documentId !== snapshot.documentId) {
      throw new ResumeRejectedError('上传中页面已刷新，无法确定这组图片的原文位置。请检查草稿中已保存的图片。');
    }
    return;
  }
  if (extra.length !== ids.length || !extra.every(item => item.id)) return;
  const byId = new Map(extra.map(item => [item.id, item]));
  if (ids.some(id => !byId.has(id))) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 照片集和本组上传的文件不一致。');
  return ids.map((id, index) => identity(byId.get(id)!, snapshot.documentId, batch.sources[index]));
}

/** Wait without ever resubmitting an uncertain upload, including after reload. */
async function settle(bridge: BrowserBridge, articleId: string, session: MediaUploadSession, total: number, progress: Progress, diagnostic: DiagnosticSink): Promise<void> {
  const pending = session.pending;
  if (!pending) return;
  const started = Date.now();
  const deadline = started + TIMEOUT;
  let reportAt = started + REPORT_INTERVAL;
  let stable: { signature: string; since: number } | undefined;
  let metadataPending = false;
  const completed = session.confirmed?.filter(image => image.source !== undefined).length ?? 0;
  do {
    const { snapshot, media } = await read(bridge, articleId, session, pending.uploadId, deadline, () => {
      if (Date.now() < reportAt) return;
      progress(`图片上传仍在等待：已确认 ${completed}/${total}，编辑器正在恢复。`);
      diagnostic('media_upload_waiting', { completed, total, state: 'editor_unavailable', elapsedSeconds: Math.floor((Date.now() - started) / 1000) });
      reportAt = Date.now() + REPORT_INTERVAL;
    });
    const { matched, extra } = reconcile(pending.before, media, snapshot.documentId);
    const size = pending.batch?.sources.length ?? 1;
    if (extra.length > size) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 上传期间出现额外图片，已停止后续上传。');
    const known = remember(matched, snapshot);
    const next = extra[0];
    let candidates: Identity[] | undefined;
    if (pending.batch) {
      candidates = matchBatch(pending.batch, extra, snapshot);
    } else if (next) {
      if (pending.candidate) {
        const matchedCandidate = reconcile([...pending.before, pending.candidate], media, snapshot.documentId).matched;
        for (const [observed, resolved] of remember(matchedCandidate, snapshot)) known.set(observed, resolved);
      } else if (next.id) {
        pending.candidate = identity(next, snapshot.documentId, pending.source);
      }
      if (pending.candidate) candidates = [pending.candidate];
    }
    const resolved = media.map(image => known.get(image) ?? image);
    metadataPending = resolved.some(image => image.id && !readyMetadata(snapshot, image));
    const previewReady = session.serverOnly || !(pending.batch || session.batched) || snapshot.previewsReady === true;
    if (candidates && previewReady && allReady(snapshot, resolved)) {
      const signature = readySignature(resolved);
      if (stable?.signature === signature) {
        if (Date.now() - stable.since >= INTERVAL) {
          session.confirmed = [...pending.before, ...candidates];
          if (pending.batch) session.batched = true;
          delete session.pending;
          diagnostic('media_upload_confirmed', { completed: completed + size, total, batchSize: size, ...counts(snapshot, resolved) });
          return;
        }
      } else {
        stable = { signature, since: Date.now() };
      }
    } else stable = undefined;
    // A failed DOM handoff does not prove the upload failed to finish.
    // Return control once; an explicit continuation observes even rejected tokens.
    if (snapshot.upload?.state === 'rejected' && !pending.interrupted) throw new Error('图片提交操作报告失败；上传可能仍在完成，请稍后继续核对。');
    if (Date.now() >= reportAt && Date.now() < deadline) {
      const count = counts(snapshot, resolved);
      progress(`X 正在保存图片，已等待 ${Math.floor((Date.now() - started) / 1000)} 秒。草稿中已保存 ${count.bound}/${total} 张。`);
      diagnostic('media_upload_waiting', { completed, total, ...count, state: metadataPending ? 'metadata_pending' : snapshot.upload?.state ?? 'unknown', elapsedSeconds: Math.floor((Date.now() - started) / 1000) });
      reportAt = Date.now() + REPORT_INTERVAL;
    }
  } while (await nextPoll(deadline));
  if (metadataPending) throw new Error(`MXP_MEDIA_STATE_UNSTABLE: 已确认 ${completed}/${total} 张。等待 60 秒后，X 仍未返回完整的图片信息。`);
  throw new Error(`MXP_MEDIA_UPLOAD_TIMEOUT: 已确认 ${completed}/${total} 张。等待 60 秒后，X 仍未确认${pending.batch ? '这组图片' : '这张图片'}是否已保存。`);
}

export async function uploadArticleMedia(bridge: BrowserBridge, articleId: string, assets: MediaAsset[], progress: Progress, diagnostic: DiagnosticSink, session: MediaUploadSession): Promise<MediaResult[]> {
  if (session.active) throw new ResumeRejectedError('图片上传正在进行，请等待当前操作结束。');
  if (new Set(assets.map(asset => asset.source)).size !== assets.length) throw new ResumeRejectedError('上传资产来源重复，操作已停止。');
  const fingerprint = createHash('sha256').update(JSON.stringify(assets.map(asset => [asset.source, asset.name, asset.mime, asset.base64]))).digest('hex');
  if (session.articleId !== undefined && (session.articleId !== articleId || session.assetsFingerprint !== fingerprint)) throw new ResumeRejectedError('草稿或图片资产已变化，不能继续此前的上传。');
  session.active = true;
  try {
    if (session.articleId === undefined) {
      const { snapshot, media } = await read(bridge, articleId, session);
      if (media.length) throw new ResumeRejectedError('开始上传前草稿已出现图片，不能将本次上传合并到已改变的内容。');
      if (!allReady(snapshot, media)) throw new Error('MXP_MEDIA_STATE_UNSTABLE: 草稿保存状态尚未就绪，未开始上传。');
      const initial = media.map(image => identity(image, snapshot.documentId));
      reconcile(initial, media, snapshot.documentId);
      if (session.body) verifyUploadBody(snapshot, session.body);
      session.body ??= inspect(snapshot.content).body;
      session.articleId = articleId;
      session.editorKind = snapshot.editorKind;
      if (snapshot.editorKind === 'lexical') session.singleOnly = true;
      session.assetsFingerprint = fingerprint;
      session.confirmed = initial;
    } else {
      const current = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: articleId });
      assertPage(current, articleId);
      if (!session.body) throw new ResumeRejectedError('缺少上传前的草稿正文，已停止继续上传。');
      verifyUploadBody(current, session.body);
      if (session.result) {
        // A direct caller rechecking a completed session must also reconcile
        // its identities. The layout coordinator does this on its own read.
        const { media } = inspect(current.content);
        const { matched, extra } = reconcile(session.confirmed ?? [], media, current.documentId);
        const known = remember(matched, current);
        if (extra.length || !allReady(current, media.map(image => known.get(image) ?? image))) {
          throw new Error('MXP_MEDIA_STATE_UNSTABLE: 已确认的图片数量或保存绑定不一致，操作已停止。');
        }
        session.result = results(session, assets);
        return session.result;
      }
    }
    if (session.pending) {
      session.pending.interrupted = true;
      progress('正在核对上次尚未确认的图片，不会重复上传。');
      await settle(bridge, articleId, session, assets.length, progress, diagnostic);
    }
    for (const [index, asset] of assets.entries()) {
      if (session.confirmed?.some(image => image.source === asset.source)) continue;
      const { snapshot, media } = await read(bridge, articleId, session);
      const confirmed = session.confirmed ?? [];
      const { matched, extra } = reconcile(confirmed, media, snapshot.documentId);
      if (extra.length) throw new Error('MXP_MEDIA_IDENTITY_AMBIGUOUS: 开始上传前出现额外图片，操作已停止。');
      const known = remember(matched, snapshot);
      if (!allReady(snapshot, media.map(image => known.get(image) ?? image))) throw new Error('MXP_MEDIA_STATE_UNSTABLE: 旧图片尚未就绪或绑定，未开始下一张上传。');
      const batch = nextBatch(assets, index, !!snapshot.batchSupported && !session.singleOnly);
      delete session.retryFrom;
      const pending: PendingUpload = { uploadId: randomUUID(), source: asset.source, before: cloneIdentities(confirmed), interrupted: false };
      if (batch.length > 1) pending.batch = { sources: batch.map(a => a.source), ids: batch.map(() => null), documentId: snapshot.documentId };
      // Persist BEFORE the bridge call: a lost reply is an uncertain submission.
      session.pending = pending;
      const completed = confirmed.filter(image => image.source !== undefined).length;
      const range = batch.length === 1 ? String(completed + 1) : `${completed + 1}–${completed + batch.length}`;
      progress(snapshot.editorKind === 'lexical' ? `正在向 X 提交第 ${range} 张图片，共 ${assets.length} 张。`
        : `正在打开 X 图片选择窗口（第 ${range} 张，共 ${assets.length} 张），最多等待 60 秒。`);
      diagnostic('media_upload_started', { completed, total: assets.length, batchSize: batch.length });
      const files = batch.map(({ name, mime, base64 }) => ({ name, mime, base64 }));
      const response = await runPage<{ state: 'submitted' | 'rejected' | 'missing' | 'not-submitted'; reason?: string; picker?: PickerStatus }>(bridge, {
        kind: 'upload', id: articleId, uploadId: pending.uploadId, asset: files[0]!, additional: files.slice(1),
        ...(snapshot.editorKind === 'lexical' ? { mediaIds: media.map(image => image.id!) } : {}),
      });
      if (response.picker) {
        const { step, retries, elapsedMs, method, menu } = response.picker;
        if (method) diagnostic('media-entry', { action: method, kind: menu ?? 'direct' });
        diagnostic('media_picker', { completed, total: assets.length, batchSize: batch.length, action: step, retries, elapsedMs, state: response.state });
      }
      if (response.state === 'not-submitted') {
        // Only this explicit page-side proof permits retrying the file. A thrown
        // bridge call or an unknown reply still leaves submission uncertain.
        delete session.pending;
        session.singleOnly = true;
        session.retryFrom = completed + 1;
        const reason = typeof response.reason === 'string' && response.reason.trim() ? response.reason.trim() : 'X 图片入口尚未准备好。';
        throw new Error(`已确认 ${completed}/${assets.length} 张，第 ${range} 张图片尚未提交。${reason}`);
      }
      if (response.state !== 'submitted') throw new Error('本次原生上传未得到确认，已保留进度；请稍后继续核对。');
      progress(`正在等待 X 保存图片 ${range}/${assets.length}。`);
      await settle(bridge, articleId, session, assets.length, progress, diagnostic);
    }
    // settle() has already observed every binding twice. Keep this checkpoint
    // before the next read so an editor remount can only retry layout.
    session.result = results(session, assets);
    return session.result;
  } catch (error) {
    if (session.pending) session.pending.interrupted = true;
    diagnostic('media_upload_stopped', { completed: session.confirmed?.filter(image => image.source !== undefined).length ?? 0, total: assets.length, pending: session.pending !== undefined, state: error instanceof PageChangedError ? 'page_changed' : error instanceof ResumeRejectedError ? 'resume_rejected' : session.retryFrom ? 'not-submitted' : 'unconfirmed' });
    throw error;
  } finally {
    session.active = false;
  }
}
