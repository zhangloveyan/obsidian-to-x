import { createHash } from 'node:crypto';
import { serializeContent } from '../content/article';
import type { BrowserBridge, DiagnosticSink, DraftRequest, DraftResult, MediaAsset, Progress, UploadedMedia, XContent } from '../model';
import { DraftMediaPendingError, openArticleList, PageChangedError, PageOperationError, ResumeRejectedError, runPage, verifyInjectedMedia, waitFor } from './x-page';
import { assertPage, uploadArticleMedia, verifyUploadBody, type MediaUploadSession } from './media-upload';
import { contentMediaIds, markdownIssue, toXContentState, verifyContent, verifyDraft, verifyMutation } from './x-protocol';
import type { DraftSnapshot } from './x-protocol';
import { FormattingMismatchError } from './formatting';

// X's internal web operations are not a public API. Reload verification below
// is mandatory: a successful HTTP response alone is never a successful save.
const operations = {
  title: { name: 'ArticleEntityUpdateTitle', id: 'x75E2ABzm8_mGTg1bz8hcA', label: '保存标题' },
  content: { name: 'ArticleEntityUpdateContent', id: 'M7N2FrPrlOmu-YrVIBxFnQ', label: '保存正文' },
  cover: { name: 'ArticleEntityUpdateCoverMedia', id: 'Es8InPh7mEkK9PxclxFAVQ', label: '保存封面' },
};

interface MutationInput { article: string; operation: string; query: string; variables: Record<string, unknown>; }

type DraftLayout = Pick<DraftRequest, 'title' | 'blocks'> & { cover?: Pick<MediaAsset, 'source'> };

/** In-memory progress for one article and one draft; never persisted with credentials. */
export interface DraftSaveSession {
  fingerprint?: string;
  draft?: DraftResult;
  mediaUpload?: MediaUploadSession;
  /** No image bytes. An interrupted layout can resume with uploads disabled. */
  layout?: DraftLayout;
  seedContent?: XContent;
  seeded?: boolean;
  media?: Array<UploadedMedia & { source: string; localIdIsFallback?: boolean }>;
  resumable?: boolean;
  knownContent?: XContent;
  submittedContent?: XContent;
  pendingVerification?: {
    id: string; title: string; cover: string | null; previousDocument?: string;
    sourceLines: Array<number | undefined>;
  };
}

function rememberContent(snapshot: DraftSnapshot): XContent {
  if (snapshot.readIssue) throw new Error(snapshot.readIssue);
  const content = snapshot.content as XContent;
  verifyContent(content, content);
  return structuredClone(content);
}

function assertUnchangedContent(snapshot: DraftSnapshot, session: DraftSaveSession): void {
  if (snapshot.readIssue) throw new Error(snapshot.readIssue);
  for (const expected of [session.knownContent, session.submittedContent]) {
    if (!expected) continue;
    try {
      verifyContent(expected, snapshot.content, { phase: 'protect' });
      if (snapshot.renderedMarkdown?.length) {
        const source = expected === session.submittedContent ? expected : session.seedContent;
        if (source) {
          const issue = markdownIssue(source, snapshot.renderedMarkdown, { phase: 'protect' });
          if (issue) throw new ResumeRejectedError(issue);
        }
      }
      return;
    } catch (error) {
      // Only the submitted snapshot is guaranteed to follow the source order.
      if (expected === session.submittedContent && error instanceof FormattingMismatchError) throw error;
    }
  }
  throw new ResumeRejectedError('X 草稿正文已改变或无法核对，已停止保存以保护当前内容。请先检查草稿后另存。');
}

function protectMetadata(snapshot: DraftSnapshot, title = '', cover: string | null = null): void {
  if (!snapshot.saved) throw new Error('X 尚未返回这篇草稿的保存记录。');
  if ((snapshot.saved.title && snapshot.saved.title !== title) ||
      (snapshot.editorKind === 'lexical' && snapshot.titleInputs.some(value => value && value !== title))) {
    throw new ResumeRejectedError('X 草稿的标题已改变，已停止保存以保留你的修改。');
  }
  if (snapshot.saved.cover && snapshot.saved.cover !== cover) {
    throw new ResumeRejectedError('X 草稿的封面已改变，已停止保存以保留你的修改。');
  }
}

async function webMutation(input: MutationInput): Promise<unknown> {
  if (location.hostname !== 'x.com' || !location.pathname.endsWith(`/articles/edit/${input.article}`)) throw new Error('页面已离开本次草稿，保存已停止。');
  const csrf = document.cookie.split(';').map(item => item.trim()).find(item => item.startsWith('ct0='))?.slice(4);
  if (!csrf) throw new Error('未读取到 X 登录会话，请先在 Chrome 登录 X。');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 25_000);
  try {
    const response = await fetch(`/i/api/graphql/${input.query}/${input.operation}`, {
      method: 'POST', credentials: 'include', signal: abort.signal,
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-active-user': 'yes',
        // Public X web-client bearer value; the user's session stays in Chrome.
        Authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      },
      body: JSON.stringify({
        queryId: input.query,
        variables: input.variables,
        features: {
          profile_label_improvements_pcf_label_in_post_enabled: true,
          responsive_web_profile_redirect_enabled: false,
          rweb_tipjar_consumption_enabled: false,
          verified_phone_label_enabled: false,
          responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
          responsive_web_graphql_timeline_navigation_enabled: true,
        },
      }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } finally { clearTimeout(timer); }
}

async function mutate(bridge: BrowserBridge, article: string, kind: keyof typeof operations, variables: Record<string, unknown>, diagnostic: DiagnosticSink): Promise<void> {
  const operation = operations[kind];
  const input: MutationInput = { article, operation: operation.name, query: operation.id, variables };
  const started = Date.now();
  let result: unknown;
  try {
    result = await bridge.evaluate<unknown>(`(${webMutation.toString()})(${JSON.stringify(input)})`);
  } catch (error) {
    diagnostic('mutation-transport-failed', { operation: operation.name, durationMs: Date.now() - started });
    throw error;
  }
  const response = result as { status?: unknown; body?: { errors?: unknown } | null } | null;
  const errors = response?.body?.errors;
  diagnostic('mutation-result', { operation: operation.name, durationMs: Date.now() - started, httpStatus: typeof response?.status === 'number' ? response.status : null, graphqlErrors: Array.isArray(errors) ? errors.length : errors === undefined || errors === null ? 0 : 1 });
  verifyMutation(result, operation.label);
}

function writeContent(bridge: BrowserBridge, article: string, content: XContent, diagnostic: DiagnosticSink): Promise<void> {
  return mutate(bridge, article, 'content', { article_entity: article, content_state: toXContentState(content) }, diagnostic);
}

function requestedAssets(request: DraftRequest): MediaAsset[] {
  if (!request.title.trim()) throw new Error('文章标题不能为空。');
  if (!request.blocks.length) throw new Error('文章正文不能为空。');
  const bySource = new Map<string, MediaAsset>();
  for (const asset of [...request.images, ...(request.cover ? [request.cover] : [])]) {
    const previous = bySource.get(asset.source);
    if (previous && (previous.base64 !== asset.base64 || previous.mime !== asset.mime)) throw new Error(`同一来源的图片数据不一致：${asset.source}`);
    bySource.set(asset.source, asset);
  }
  const sources = new Set(request.blocks.flatMap(block => block.type === 'image' ? [block.source] : []));
  const result: MediaAsset[] = [];
  for (const source of sources) {
    const asset = bySource.get(source);
    if (!asset) throw new Error(`没有读取到正文图片：${source}`);
    result.push(asset);
  }
  if (request.cover && !sources.has(request.cover.source)) result.push(request.cover);
  for (const asset of result) {
    if (!asset.base64 || !asset.mime.startsWith('image/') || !asset.name) throw new Error(`图片数据无效：${asset.source}`);
  }
  return result;
}

function hasEmptyBody(snapshot: DraftSnapshot): boolean {
  const content = snapshot.content as { blocks?: Array<{ type: string; text: string; entity_ranges: unknown[] }> } | null;
  return Boolean(content?.blocks?.length && content.blocks.every(block => block.type === 'unstyled' && block.text === '' && block.entity_ranges.length === 0));
}

function assertEmptyDraft(snapshot: DraftSnapshot): void {
  if (!snapshot.saved || snapshot.saved.title || snapshot.saved.cover || snapshot.saved.media.length) throw new Error('新建入口没有返回空白草稿，已停止以保护已有内容。');
  if (!hasEmptyBody(snapshot) || (snapshot.editorKind === 'lexical' && snapshot.titleInputs.some(Boolean))) throw new Error('新建草稿不是空白内容，已停止保存。');
}

async function reloadSeed(bridge: BrowserBridge, draft: DraftResult, beforeReload: (snapshot: DraftSnapshot) => void): Promise<DraftSnapshot> {
  const current = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
  if (current.id !== draft.id) throw new PageChangedError();
  protectMetadata(current);
  beforeReload(current);
  await bridge.call('browser_navigate', { url: draft.url });
  let lastIssue = '', since = 0;
  return waitFor('等待草稿重新加载', async () => {
    const snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
    if (snapshot.id !== draft.id) throw new PageChangedError();
    // Allow the editor and the persisted record to catch up after a render.
    // A persistent mismatch is actionable even if the page is fully loaded.
    if (snapshot.readIssue) {
      if (snapshot.readIssue !== lastIssue) { lastIssue = snapshot.readIssue; since = Date.now(); }
      if (snapshot.saved && Date.now() - since >= 3000) throw new PageOperationError(lastIssue + '已暂停保存，请检查当前草稿。');
      throw new Error(lastIssue);
    }
    lastIssue = '';
    if (!snapshot.content) throw new Error('X 正文编辑器尚未加载完成。');
    if (!snapshot.saved) throw new Error('X 尚未返回这篇草稿的保存记录。');
    return snapshot;
  });
}

type LayoutCheck =
  | { state: 'ready'; media: Map<string, UploadedMedia> }
  | { state: 'album'; documentId: string }
  | { state: string; issue: string; canReload: boolean };

const LAYOUT_TIMEOUT = 60_000;
const LAYOUT_INTERVAL = 1000;

function editorImageCount(view: DraftSnapshot): number | null {
  if (!view.content) return null;
  try { return contentMediaIds(view.content).length; }
  catch { return null; } // Incomplete media data must not break diagnostics.
}

function interruptedPageRead(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof PageChangedError || error instanceof PageOperationError || error instanceof ResumeRejectedError) return false;
  return /Execution context was destroyed|Cannot find context with specified id|浏览器连接或操作超时|page\.(?:goto|evaluate): Timeout \d+ms exceeded/i.test(error.message);
}

/** Only the read-only part of layout may recover automatically. Never replay
 * a file submission, a native album edit or a mutation with a lost reply. */
async function prepareLayout(bridge: BrowserBridge, draft: DraftResult, upload: MediaUploadSession, seed: XContent,
  initial: DraftSnapshot | undefined, progress: Progress, note: DiagnosticSink) {
  const { result: uploaded, body } = upload;
  if (!uploaded || !body) throw new ResumeRejectedError('缺少已核验的正文或图片记录，已停止排版。');
  const nativeAlbum = upload.batched && !upload.serverOnly;
  let reloadingDocument: string | undefined;
  const inspect = (view: DraftSnapshot): LayoutCheck => {
    assertPage(view, draft.id);
    const probe = view.editorProbe;
    if (probe && probe.draftEditors > 1) throw new PageOperationError('X 页面上有多个正文编辑器，请检查当前草稿。');
    if (view.saved) protectMetadata(view);
    else if (view.editorKind === 'lexical' && view.titleInputs.some(Boolean)) throw new ResumeRejectedError('X 草稿的标题已改变，已停止排版以保留你的修改。');
    const pending = (state: string, issue: string): LayoutCheck => ({
      state, issue,
      // A reload discards native file handles. Also avoid replacing any
      // visible editor whose body could not be checked for edits.
      canReload: !nativeAlbum && !view.readIssue && Boolean(view.content || (!probe?.hasEditableContent && !view.titleInputs.some(Boolean))),
    });
    if (view.readIssue && !view.pendingReason) throw new PageOperationError(view.readIssue);
    if (!view.content) {
      if (view.pendingReason === 'record_pending') return pending('record_pending', 'X 尚未返回这篇草稿的保存记录。');
      return pending(view.pendingReason ?? 'editor_pending', view.readIssue ??
        (view.pendingReason === 'body_pending' ? 'X 草稿正文尚未加载完成。' : 'X 正文编辑器尚未加载完成。'));
    }
    verifyUploadBody(view, body, seed);
    if (!view.saved) return pending('record_pending', 'X 尚未返回这篇草稿的保存记录。');
    if (reloadingDocument && (!view.documentId || reloadingDocument === view.documentId)) return pending('reload_pending', 'X 草稿页尚未完成刷新。');
    if (nativeAlbum && view.editorKind !== 'lexical') {
      if (!view.documentId || !view.previewsReady) return pending('preview_pending', 'X 正在加载照片集预览。');
      return { state: 'album', documentId: view.documentId };
    }
    try {
      return { state: 'ready', media: verifyInjectedMedia(view, uploaded) };
    } catch (error) {
      if (error instanceof DraftMediaPendingError) return pending(error.state, error.message);
      throw error;
    }
  };
  const started = Date.now();
  const deadline = started + LAYOUT_TIMEOUT;
  let previous = '', reportAt = 0;
  const report = (view: DraftSnapshot, state: string, retry: boolean) => {
    const details = {
      state, retry, kind: view.editorKind ?? 'unknown', editorReady: !!view.content, savedRecordReady: !!view.saved,
      editorCandidates: view.editorProbe?.candidates ?? null, draftEditors: view.editorProbe?.draftEditors ?? null,
      visibleContent: view.editorProbe?.hasEditableContent ?? null, expectedImages: uploaded.length,
      editorImages: editorImageCount(view),
      boundImages: view.saved?.media.length ?? 0, previewsReady: view.previewsReady ?? null,
    };
    const key = JSON.stringify(details);
    if (key === previous && Date.now() < reportAt) return;
    previous = key;
    reportAt = Date.now() + 10_000;
    note('layout-state', { ...details, elapsedMs: Date.now() - started });
  };
  let retry = false, issue = '暂时无法读取 X 草稿。';
  const timeout = () => new Error('等待图片排版超时：' + issue);
  const read = async () => {
    try {
      return await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id }, Math.max(1, deadline - Date.now()));
    } catch (error) {
      const interrupted = interruptedPageRead(error);
      note('layout-read-failed', { retry, state: error instanceof PageChangedError ? 'page_changed' : interrupted ? 'context_pending' : 'read_failed', elapsedMs: Date.now() - started });
      if (interrupted) return undefined;
      if (Date.now() >= deadline && !(error instanceof PageChangedError)) throw timeout();
      throw error;
    }
  };
  let view = initial ?? await read();
  let pollStart = started;
  for (;;) {
    if (Date.now() > deadline) throw timeout();
    let check: LayoutCheck;
    if (view) {
      try { check = inspect(view); }
      catch (error) {
        report(view, error instanceof PageChangedError ? 'page_changed' : 'conflict', retry);
        throw error;
      }
      report(view, check.state, retry);
      if (!('issue' in check)) return { view, check };
    } else {
      // No URL was observed. Only another read is safe until we can prove
      // that Chrome is still showing the same draft.
      check = { state: 'context_pending', issue: '浏览器暂时无法读取 X 草稿页面。', canReload: false };
    }
    issue = check.issue;
    if (Date.now() >= deadline) throw timeout();
    if (!retry) {
      retry = true;
      const reload = check.canReload;
      note('layout-retry', { action: reload ? 'reload' : 'wait', state: check.state, attempt: 1 });
      progress('图片已上传，正在等待 X 草稿就绪并自动重试排版，最多等待 60 秒。');
      if (reload && view) {
        reloadingDocument = view.documentId;
        issue = 'X 草稿页尚未完成刷新。';
        try {
          await bridge.call('browser_navigate', { url: draft.url }, Math.max(1, deadline - Date.now()));
        } catch (error) {
          note('layout-reload-failed', { state: check.state, elapsedMs: Date.now() - started });
          if (Date.now() >= deadline) throw timeout();
          // Navigation can time out after it already took effect. Only accept
          // a new document on the same draft. Never send a second navigation.
          if (!reloadingDocument || !interruptedPageRead(error)) throw error;
        }
      }
    }
    // Count bridge latency toward the polling interval. Never queue reads in
    // parallel or spend a fresh 60 seconds after a slow navigation.
    const delay = Math.min(pollStart + LAYOUT_INTERVAL, deadline) - Date.now();
    if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));
    pollStart = Date.now();
    if (pollStart > deadline) throw timeout();
    view = await read();
  }
}

/** Never navigate or replay a mutation on a verification-only retry. */
async function checkFinalDraft(bridge: BrowserBridge, draft: DraftResult, session: DraftSaveSession, retry: boolean, note: DiagnosticSink): Promise<string | undefined> {
  const expected = session.pendingVerification;
  const content = session.submittedContent;
  if (!expected || expected.id !== draft.id || !content) throw new ResumeRejectedError('缺少这篇草稿的核验信息，请打开 X 检查。');
  if (!retry) {
    const before = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
    if (before.id !== draft.id) throw new PageChangedError();
    expected.previousDocument ??= before.documentId;
    if (before.documentId && expected.previousDocument !== before.documentId) {
      // A user reload during the write may already have opened a fresh copy.
      // Never replace it or assume it was loaded after the final response.
      expected.previousDocument = before.documentId;
      throw new PageChangedError('保存期间 X 草稿页已刷新，请先检查原草稿，确认内容已保存后再刷新页面并重新核验。');
    }
    await bridge.call('browser_navigate', { url: draft.url });
  }
  const started = Date.now();
  let lastState = '', reportAt = 0;
  const result = await waitFor('核验已保存草稿', async () => {
    const snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id, verifySaved: true });
    if (snapshot.id !== draft.id) throw new PageChangedError();
    const fresh = Boolean(snapshot.documentId && expected.previousDocument && snapshot.documentId !== expected.previousDocument);
    const state = {
      retry, fresh, editorReady: Boolean(snapshot.content), editorCandidates: snapshot.editorProbe?.candidates ?? null,
      draftEditors: snapshot.editorProbe?.draftEditors ?? null, savedRecordReady: Boolean(snapshot.saved),
      savedBodyReady: Boolean(snapshot.saved?.contentState), boundImages: snapshot.saved?.media.length ?? 0,
      titleMatches: snapshot.saved?.title === expected.title, coverMatches: snapshot.saved?.cover === expected.cover,
    };
    const key = JSON.stringify(state);
    if (key !== lastState || Date.now() >= reportAt) {
      note('draft-verification-state', { ...state, elapsedMs: Date.now() - started });
      lastState = key;
      reportAt = Date.now() + 10_000;
    }
    if (!fresh) throw new Error('X 草稿页尚未完成刷新。请确认 X 已自动保存，再刷新原草稿页。');
    const warnings = new Set<string>();
    const method = verifyDraft(snapshot, draft.id, expected.title, content, expected.cover, expected.previousDocument, {
      phase: 'review', warnings, sourceLines: expected.sourceLines,
    });
    return { method, warnings };
  }, 60_000, 1000);
  note('draft-verified', { action: result.method, retry, elapsedMs: Date.now() - started, warnings: result.warnings.size });
  if (!result.warnings.size) return;
  const count = contentMediaIds(content).length;
  return '草稿已保存。' + (count ? count + ' 张正文图片已核对。' : '') + [...result.warnings].join('');
}

/** A missing input can only verify a submission or lay out already confirmed media. */
export async function saveDraft(bridge: BrowserBridge, input: DraftRequest | undefined, progress: Progress, diagnostic?: DiagnosticSink, session: DraftSaveSession = {}): Promise<DraftResult> {
  let draft = session.draft;
  const request = input ?? session.layout;
  const started = Date.now();
  let phase = 'validate';
  let formattingBlocks: DraftRequest['blocks'] | undefined;
  const note: DiagnosticSink = (event, details) => { try { diagnostic?.(event, { stage: phase, ...details }); } catch { /* Diagnostics must never change the save result. */ } };
  const stage = (value: string) => { phase = value; note('stage', { stage: value, elapsedMs: Date.now() - started }); };
  let lastDocument: string | undefined;
  const describe = (snapshot: DraftSnapshot) => {
    lastDocument = snapshot.documentId;
    note('draft-state', { stage: phase, kind: snapshot.editorKind ?? 'unknown', editorReady: snapshot.content !== null, savedRecordReady: snapshot.saved !== null, editorImages: editorImageCount(snapshot), boundImages: snapshot.saved?.media.length ?? 0 });
  };
  const finish = async (target: DraftResult, retry: boolean): Promise<DraftResult> => {
    stage('verify-draft');
    progress(retry ? '正在重新核验原草稿，不会再次上传…' : '正在刷新并核对完整草稿…');
    const warning = await checkFinalDraft(bridge, target, session, retry, note);
    if (!retry) await runPage(bridge, { kind: 'toast', id: target.id, warning }).catch(() => undefined);
    stage('complete');
    session.resumable = false;
    session.pendingVerification = undefined;
    progress(warning ?? '草稿已保存并核对。');
    return warning ? { ...target, warning } : target;
  };
  try {
    stage('validate');
    const fingerprint = input ? createHash('sha256').update(JSON.stringify(input)).digest('hex') : undefined;
    if (input && session.fingerprint && session.fingerprint !== fingerprint) throw new ResumeRejectedError('文章、图片或封面已改变，不能继续原草稿；请重新预览后另存新草稿。');
    if (session.pendingVerification) {
      if (!draft || !session.resumable) throw new ResumeRejectedError('缺少原草稿的核验进度。');
      return await finish(draft, true);
    }
    const completed = session.mediaUpload?.result;
    if (!request || (!input && !completed)) throw new ResumeRejectedError('没有可核验的草稿，请先检查 X 草稿箱。');
    if (completed) {
      const upload = session.mediaUpload!;
      const sources = new Set(request.blocks.flatMap(block => block.type === 'image' ? [block.source] : []));
      if (request.cover) sources.add(request.cover.source);
      if (!draft || !session.resumable || !session.seeded || !session.seedContent || !upload.body ||
          upload.articleId !== draft.id || upload.pending || upload.active || !completed.length ||
          completed.length !== sources.size || completed.some(image => !sources.delete(image.source))) {
        throw new ResumeRejectedError('草稿与已上传图片的记录不一致，已停止排版。');
      }
    }
    const assets = input ? requestedAssets(input) : [];
    if (input) {
      // Validate formatting before creating anything in the user's account.
      serializeContent(request.blocks, new Map(assets.map(asset => [asset.source, { id: 'pending', localId: 'pending', category: 'DraftTweetImage' }])));
      session.fingerprint = fingerprint;
    }
    let resumeView: DraftSnapshot | undefined;
    if (draft) {
      stage('resume-draft');
      // Probe the currently controlled page before doing anything else. Never
      // navigate back or replace another tab's content during a continuation.
      const current = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
      if (current.id !== draft.id) throw new PageChangedError();
      if (!session.resumable || (!session.seedContent && !session.mediaUpload)) throw new ResumeRejectedError('当前草稿没有可继续的保存进度，请先检查草稿后另存。');
      const intendedCover = session.media?.find(item => item.source === request.cover?.source)?.id;
      if (!completed || session.media) protectMetadata(current, session.media ? request.title : '', intendedCover);
      if (session.media || !session.mediaUpload) assertUnchangedContent(current, session);
      if (completed) resumeView = current;
      progress('正在继续当前 X 草稿…');
      describe(current);
    } else {
      stage('open-article-list');
      progress('正在打开 X 文章列表…');
      note('article-tab', { action: await openArticleList(bridge) });
      stage('create-draft');
      const created = await waitFor('等待新建文章入口', () => runPage<{ previous: string[]; method?: string }>(bridge, { kind: 'create' }));
      note('draft-entry', { action: created.method ?? 'unknown', count: created.previous.length });
      stage('wait-draft-editor');
      progress('正在等待 X 草稿编辑器就绪…');
      let retryAt = Infinity;
      let lastReadiness = '';
      const empty = await waitFor('等待新草稿编辑器', async () => {
        const snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', ...(draft ? { id: draft.id } : {}) });
        if (draft && snapshot.id !== draft.id) throw new PageChangedError();
        if (snapshot.id && !draft) {
          const url = `https://x.com/compose/articles/edit/${snapshot.id}`;
          if (created.previous.includes(snapshot.id)) throw new PageOperationError(`新建入口打开了已有草稿，已停止保存：${url}`);
          draft = { id: snapshot.id, url };
          session.draft = draft;
          retryAt = Date.now() + 10_000;
        }
        if (!snapshot.id && new URL(snapshot.url).pathname !== '/compose/articles') throw new PageChangedError();
        const probe = snapshot.editorProbe;
        const readiness = {
          draftOpen: Boolean(snapshot.id), kind: snapshot.editorKind ?? 'unknown', editorReady: snapshot.content !== null, savedRecordReady: snapshot.saved !== null,
          editorCandidates: probe?.candidates ?? null, candidatesWithFiber: probe?.candidatesWithFiber ?? null, draftEditors: probe?.draftEditors ?? null,
        };
        const encoded = JSON.stringify(readiness);
        if (encoded !== lastReadiness) {
          lastReadiness = encoded;
          note('draft-editor-readiness', readiness);
        }
        if (draft && snapshot.content && snapshot.saved) return snapshot;
        // A remount can hide earlier edits. Once seen, never reload this draft automatically.
        if (draft && (probe?.hasEditableContent || snapshot.titleInputs.some(Boolean) || snapshot.saved?.title ||
            snapshot.saved?.cover || snapshot.saved?.media.length || (snapshot.content && !hasEmptyBody(snapshot)))) {
          retryAt = Infinity;
        }
        if (draft && Date.now() >= retryAt && snapshot.url === draft.url && probe?.hasEditableContent === false && probe.draftEditors <= 1) {
          retryAt = Infinity;
          progress('正在重新打开刚创建的 X 草稿…');
          note('draft-editor-reopen', readiness);
          await bridge.call('browser_navigate', { url: draft.url });
        }
        if (snapshot.readIssue) throw new Error(snapshot.readIssue);
        if (draft) throw new Error(snapshot.content ? '已打开草稿，但未读到 X 的草稿保存记录。' : '已打开草稿，但未识别到 X 的正文编辑器。');
        return null;
      });
      draft = session.draft;
      if (!draft) throw new Error('没有读取到新草稿地址。');
      assertEmptyDraft(empty);
      session.knownContent = rememberContent(empty);
      describe(empty);
    }
    stage('write-editor');
    let media = new Map<string, UploadedMedia>();
    if (assets.length || completed) {
      if (!session.seeded) {
        stage('prepare-editor');
        progress('正在保存上传前的正文…');
        const seed = serializeContent(request.blocks.filter(block => block.type !== 'image'), new Map());
        if (!session.seedContent) {
          session.seedContent = structuredClone(seed);
          session.submittedContent = structuredClone(seed);
          let alreadyEmpty = false;
          if (session.knownContent) {
            try { verifyContent(seed, session.knownContent); alreadyEmpty = true; } catch { /* The article has text to prepare. */ }
          }
          if (!alreadyEmpty) await writeContent(bridge, draft.id, seed, note);
        } else {
          const current = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
          assertUnchangedContent(current, session);
          let alreadySaved = false;
          try { verifyContent(seed, current.content, { phase: 'protect', renderedMarkdown: current.renderedMarkdown }); alreadySaved = true; } catch { /* The first request may have failed before saving. */ }
          if (!alreadySaved) {
            // Retrying the initial save is safe only while the original draft
            // is still entirely empty and no native upload has started.
            assertEmptyDraft(current);
            await writeContent(bridge, draft.id, seed, note);
          }
        }
        // Read after reload even when an uncertain response already produced
        // the desired body in the live editor.
        const prepared = await reloadSeed(bridge, draft, current => {
          if (current.readIssue) throw new Error(current.readIssue);
          if (hasEmptyBody(current)) return assertEmptyDraft(current);
          // Immediately after the initial request X can show either the blank
          // draft or the imported text. Keep the fresh import as our baseline.
          try { verifyContent(seed, current.content, { phase: 'import', renderedMarkdown: current.renderedMarkdown }); }
          catch { throw new ResumeRejectedError('刷新前发现 X 草稿正文已改变，已暂停保存以保护当前内容。'); }
        });
        await waitFor('核验上传前正文', async () => {
          const snapshot = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft!.id });
          if (snapshot.readIssue) throw new Error(snapshot.readIssue);
          protectMetadata(snapshot);
          verifyContent(seed, snapshot.content, { phase: 'import', renderedMarkdown: snapshot.renderedMarkdown });
          session.knownContent = rememberContent(snapshot);
          return true;
        });
        describe(prepared);
        session.seeded = true;
        session.submittedContent = undefined;
      }
      if (session.media) media = new Map(session.media.map(image => [image.source, image]));
      else {
        if (!session.seedContent) throw new ResumeRejectedError('缺少已核验的上传前正文，不能继续保存。');
        if (!session.mediaUpload) {
          await runPage(bridge, { kind: 'focus', id: draft.id });
          await bridge.call('browser_press_key', { key: process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End' });
          const focused = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
          if (focused.readIssue) throw new Error(focused.readIssue);
          protectMetadata(focused);
          assertUnchangedContent(focused, session);
        }
        const upload = session.mediaUpload ??= { body: session.knownContent };
        if (!completed) stage('upload-images');
        const uploaded = completed ?? await uploadArticleMedia(bridge, draft.id, assets, progress, note, upload);
        session.layout ??= structuredClone({ title: request.title, blocks: request.blocks,
          ...(request.cover ? { cover: { source: request.cover.source } } : {}) });
        stage('arrange-images');
        progress('图片已上传，正在核对原草稿并按原文排版…');
        const { view: current, check } = await prepareLayout(bridge, draft, upload, session.seedContent, resumeView, progress, note);
        let verified = current;
        if (check.state === 'album') {
          progress('正在拆分照片集，按原文顺序排版图片…');
          session.knownContent = rememberContent(current);
          const bySource = new Map(uploaded.map(image => [image.source, image]));
          // Keep every upload bound once during the native save. A separate
          // cover or repeated source is handled by the canonical write below.
          const used = new Set<string>();
          const layout = request.blocks.filter(block => {
            if (block.type !== 'image') return true;
            if (used.has(block.source)) return false;
            used.add(block.source);
            return true;
          });
          for (const image of uploaded) {
            if (!used.has(image.source)) layout.push({ type: 'image', source: image.source, alt: '' });
          }
          const positions = layout.map(block => block.type === 'image' ? bySource.get(block.source)!.id : null);
          const arranged = await runPage<boolean>(bridge, { kind: 'arrange', id: draft.id, layout: {
            documentId: check.documentId, before: session.knownContent, positions,
          } });
          if (arranged !== true) throw new Error('MXP_RELOCATION_UNSTABLE: 照片集排版尚未确认，请稍后继续核对。');
          verified = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
          formattingBlocks = layout;
          protectMetadata(verified);
          verifyUploadBody(verified, upload.body!, session.seedContent);
          verifyContent(serializeContent(layout, bySource), verified.content, { phase: 'import' });
          formattingBlocks = undefined;
          media = verifyInjectedMedia(verified, uploaded);
        } else {
          media = check.media;
        }
        session.knownContent = rememberContent(verified);
        session.media = [...media].map(([source, image]) => ({ ...image, source }));
        describe(verified);
        note('editor-save-verified', { images: uploaded.length });
      }
    }
    const content = serializeContent(request.blocks, media);
    const cover = request.cover ? media.get(request.cover.source) : undefined;
    if (request.cover && !cover) throw new Error('封面上传结果缺失。');
    progress('正在保存标题、正文和封面…');
    if (resumeView?.saved?.title !== request.title) {
      stage('save-title');
      await mutate(bridge, draft.id, 'title', { articleEntityId: draft.id, title: request.title }, note);
    }
    stage('save-content');
    // The title request can take seconds. Check again just before replacing
    // the temporary upload layout, including edits during that request.
    const latest = await runPage<DraftSnapshot>(bridge, { kind: 'read', id: draft.id });
    if (latest.id !== draft.id || (lastDocument && latest.documentId !== lastDocument)) throw new PageChangedError();
    protectMetadata(latest, request.title, cover?.id);
    assertUnchangedContent(latest, session);
    if (session.media) {
      // An independent cover may already have left the body on a retry.
      // Every image still referenced by this layout must remain bound.
      const bound = new Set(latest.saved!.media);
      const currentIds = new Set(contentMediaIds(latest.content));
      if ([...currentIds].some(id => !bound.has(id)) || [...bound].some(id => !currentIds.has(id) && id !== cover?.id)) {
        throw new Error('排版前 X 草稿的图片绑定已变化，请稍后继续核对。');
      }
    }
    session.submittedContent = structuredClone(content);
    // The native split already autosaved the final body in the usual case.
    // Repeated sources and independent covers still need the final projection.
    let savedByEditor = false;
    if (session.mediaUpload?.batched && session.knownContent) {
      try { verifyContent(content, session.knownContent); savedByEditor = true; }
      catch { /* The temporary upload layout differs from the final body. */ }
    }
    if (!savedByEditor) await writeContent(bridge, draft.id, content, note);
    if (cover) {
      stage('save-cover');
      await mutate(bridge, draft.id, 'cover', { articleEntityId: draft.id, coverMedia: { media_id: cover.id, media_category: cover.category } }, note);
    }
    session.pendingVerification = {
      id: draft.id, title: request.title, cover: cover?.id ?? null, previousDocument: lastDocument,
      sourceLines: request.blocks.map(block => block.type === 'text' ? block.sourceLine : undefined),
    };
    return await finish(draft, false);
  } catch (error) {
    note('failure', { stage: phase, elapsedMs: Date.now() - started, code: error instanceof PageChangedError ? 'page-changed' : 'save-failed', draftCreated: draft !== undefined });
    if (error instanceof FormattingMismatchError) {
      session.resumable = false;
      // A native album split is verified against its own temporary layout.
      const final = phase === 'verify-draft' || (phase === 'resume-draft' && session.media);
      const block = (formattingBlocks ?? (final ? request?.blocks : request?.blocks.filter(block => block.type !== 'image')))?.[error.blockIndex];
      const line = block?.type === 'text' ? block.sourceLine : session.pendingVerification?.sourceLines[error.blockIndex];
      throw new FormattingMismatchError(error.blockIndex, error.reason, error.details, line, draft?.url);
    }
    session.resumable = !(error instanceof ResumeRejectedError) && Boolean(session.pendingVerification || session.seedContent || session.mediaUpload);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${detail}${draft ? session.resumable
      ? `\n保存进度已保留，可继续当前草稿：${draft.url}`
      : `\n已创建的草稿可在此恢复，请先检查后再重试：${draft.url}` : ''}`);
  }
}
