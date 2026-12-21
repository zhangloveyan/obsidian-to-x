import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { BrowserBridge, DraftRequest, XContent } from '../src/model';
import { parseNote, serializeContent } from '../src/content/article';
import { saveDraft, type DraftSaveSession } from '../src/browser/x-draft';
import { FormattingMismatchError } from '../src/browser/formatting';
import { classifyDiagnosticError } from '../src/diagnostics';
import type { DraftSnapshot } from '../src/browser/x-protocol';

function fastPolling(t: TestContext) {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, delay = 0) => { now += delay; queueMicrotask(callback); return 0; }) as unknown as typeof setTimeout);
  return (ms: number) => { now += ms; };
}

function resumableBrowser(options: { failTitle?: boolean; pendingTransportFailure?: boolean; seedResponseFailure?: boolean; seedNotSaved?: boolean; contentResponseFailure?: boolean; readBack?: (content: XContent, final: boolean) => void; verify?: (view: DraftSnapshot) => void } = {}) {
  const request: DraftRequest = {
    title: 'Continue this article',
    blocks: [{ type: 'text', kind: 'unstyled', text: 'Body with a photo', styles: [], links: [] }, { type: 'image', source: 'photo.png', alt: '' }],
    images: [{ source: 'photo.png', name: 'photo.png', mime: 'image/png', base64: 'aW1hZ2U=' }],
  };
  const image = { source: 'photo.png', id: 'saved-photo', localId: 'local-photo', entityKey: 'image-0', category: 'DraftTweetImage' };
  const activity: string[] = [];
  let titleFailed = false;
  let seedFailed = false;
  let finalFailed = false;
  let uploadCount = 0;
  let uploadsVisible = false;
  let title = '';
  let seed = serializeContent([], new Map());
  let finalContent: XContent | undefined;
  let contentWrites = 0;
  let finalReads = 0;
  let reloads = 0;
  let away = false;
  let userEdited = false;
  const bridge: BrowserBridge = {
    async call(name, args) {
      activity.push(`${name}:${args.url ?? args.action ?? ''}`);
      if (name === 'browser_navigate' && String(args.url).includes('/edit/')) reloads++;
      return { content: [{ type: 'text', text: '- 0: (current) [X](https://x.com/home)' }] };
    },
    async evaluate<T>(expression: string): Promise<T> {
      const action = (expression.endsWith(')()') && expression.includes('function createArticleDraft(') ? { kind: 'create' }
        : JSON.parse(expression.slice(expression.lastIndexOf(')(') + 2, -1))) as { kind?: string; id?: string; uploadId?: string; operation?: string; variables?: Record<string, unknown>; verifySaved?: boolean };
      activity.push(action.kind ?? action.operation!);
      if (away) throw new Error('MXP_PAGE_CHANGED: 浏览器已离开本次草稿，操作已停止。');
      if (action.kind === 'create') return { previous: [] } as T;
      if (action.kind === 'toast' || action.kind === 'focus') return true as T;
      if (action.kind === 'upload') {
        uploadCount++;
        if (options.pendingTransportFailure && uploadCount === 1) throw new Error('Upload response connection lost');
        uploadsVisible = true;
        return { state: 'submitted' } as T;
      }
      if (action.operation === 'ArticleEntityUpdateTitle') {
        if (options.failTitle && !titleFailed) { titleFailed = true; return { status: 503, body: null } as T; }
        title = String(action.variables!.title);
        return { status: 200, body: { data: { saved: true } } } as T;
      }
      if (action.operation === 'ArticleEntityUpdateContent') {
        contentWrites++;
        const content = structuredClone(action.variables!.content_state as XContent);
        options.readBack?.(content, uploadCount > 0);
        if (!uploadCount) {
          if (!options.seedNotSaved || seedFailed) seed = content;
          if (options.seedResponseFailure && !seedFailed) { seedFailed = true; return { status: 503, body: null } as T; }
        } else {
          finalContent = content;
          if (options.contentResponseFailure && !finalFailed) { finalFailed = true; return { status: 503, body: null } as T; }
        }
        return { status: 200, body: { data: { saved: true } } } as T;
      }
      const current = structuredClone(finalContent ?? seed);
      if (!finalContent && uploadsVisible) {
        current.blocks.push({ key: 'photo', type: 'atomic', text: ' ', data: {}, inline_style_ranges: [], entity_ranges: [{ key: 100, offset: 0, length: 1 }] });
        current.entity_map.push({ key: '100', value: { type: 'MEDIA', mutability: 'IMMUTABLE', data: { mediaItems: [{ mediaId: image.id, localMediaId: image.localId, mediaCategory: image.category }] } } });
      }
      if (userEdited) current.blocks.push({ key: 'user-edit', type: 'unstyled', text: 'My new text in X', data: {}, inline_style_ranges: [], entity_ranges: [] });
      if (finalContent) finalReads++;
      const view: DraftSnapshot = { id: '123', url: 'https://x.com/compose/articles/edit/123', documentId: `doc-${reloads}`, titleInputs: [title], saved: { title, cover: null, media: uploadsVisible ? [image.id] : [] }, content: current, ...(action.uploadId ? { upload: { state: 'submitted' } } : {}) };
      if (action.verifySaved) options.verify?.(view);
      return view as T;
    },
    async close() { throw new Error('The caller owns the connection'); },
  };
  return { bridge, request, activity, finalReads: () => finalReads, uploads: () => uploadCount, contentWrites: () => contentWrites, finishPending: () => { uploadsVisible = true; }, leavePage: () => { away = true; }, editBody: () => { userEdited = true; } };
}

// Model X importing raw code-point ranges and exposing UTF-16 editor positions.
function importIntoEditor(content: XContent): void {
  for (const block of content.blocks) {
    const points = [...block.text];
    for (const range of [...block.inline_style_ranges, ...block.entity_ranges]) {
      const { offset, length } = range;
      range.offset = points.slice(0, offset).join('').length;
      range.length = points.slice(offset, offset + length).join('').length;
    }
  }
}

test('initial save, retry and final write all convert ranges exactly once across image upload', async t => {
  fastPolling(t);
  const writes: XContent[] = [];
  const run = resumableBrowser({ seedResponseFailure: true, seedNotSaved: true, readBack(content) {
    writes.push(structuredClone(content));
    importIntoEditor(content);
  } });
  run.request.blocks = parseNote('> 📋 **可以这样说：**\n> [示例😀](https://example.com)\n\n![[photo.png]]', 'note').blocks;
  const session: DraftSaveSession = {};
  const save = () => saveDraft(run.bridge, run.request, () => undefined, undefined, session);
  await assert.rejects(save, /503/);
  assert.equal(session.resumable, true);
  await save();
  assert.equal(run.uploads(), 1);
  assert.equal(writes.length, 3);
  for (const write of writes) {
    assert.deepEqual(write.blocks[0]?.inline_style_ranges, [{ offset: 2, length: 6, style: 'Bold' }]);
    assert.deepEqual(write.blocks[0]?.entity_ranges, [{ key: 0, offset: 9, length: 3 }]);
  }
  assert.deepEqual(writes[2]?.blocks[1]?.entity_ranges, [{ key: 1, offset: 0, length: 1 }]);
  assert.equal(session.seedContent?.blocks[0]?.inline_style_ranges[0]?.offset, 3);
});

for (const failFinal of [false, true]) {
  test(failFinal ? 'final styling differences warn at the source line without failing the save' : 'initial style loss is restored by writing the original after upload', async t => {
    fastPolling(t);
    const run = resumableBrowser({ readBack(content, final) {
      importIntoEditor(content);
      if (final === failFinal) content.blocks.find(block => block.type === 'blockquote')!.inline_style_ranges[0]!.offset++;
    } });
    run.request.blocks = parseNote('---\ntags: []\n---\n# 标题\n\n![[photo.png]]\n\n> 📋 **可以这样说：**\n> 下一行有 token 和 HTTP 404', 'note').blocks;
    const session: DraftSaveSession = {};
    const logs: unknown[] = [];
    const messages: string[] = [];
    const result = await saveDraft(run.bridge, run.request, message => messages.push(message), (event, detail) => logs.push([event, detail]), session);
    assert.equal(result.warning, failFinal ? '草稿已保存。1 张正文图片已核对。请检查原文第 8 行附近的文字样式。' : undefined);
    assert.equal(messages.at(-1), result.warning ?? '草稿已保存并核对。');
    assert.equal(result.url, 'https://x.com/compose/articles/edit/123');
    assert.equal(run.uploads(), 1);
    assert.equal(run.contentWrites(), 2);
    assert.equal(session.pendingVerification, undefined);
    assert.equal(session.resumable, false);
    assert.doesNotMatch(JSON.stringify(logs), /下一行|可以这样说/);
  });
}

test('a changed link target remains a blocking error with source context even beside an unrelated style warning', async t => {
  fastPolling(t);
  const run = resumableBrowser({ readBack(content, final) {
    if (!final) return;
    content.blocks[0]!.inline_style_ranges = [];
    content.entity_map.find(e => e.value.type === 'LINK')!.value.data.url = 'https://wrong.example';
  } });
  run.request.blocks = parseNote('**开头**\n\n![[photo.png]]\n\n[检查链接](https://example.org)', 'note').blocks;
  const session: DraftSaveSession = {};
  await assert.rejects(saveDraft(run.bridge, run.request, () => {}, undefined, session), (error: unknown) => {
    assert.ok(error instanceof FormattingMismatchError);
    assert.match(error.message, /原文第 5 行起，链接地址与 X 草稿不一致/);
    assert.match(error.message, /请检查链接 「检查链接」/);
    assert.equal(error.draftUrl, 'https://x.com/compose/articles/edit/123');
    assert.doesNotMatch(error.message, /超时|继续当前草稿|wrong.example/);
    assert.equal(classifyDiagnosticError(error).code, 'formatting_mismatch');
    return true;
  });
  assert.equal(session.resumable, false);
  assert.equal(run.uploads(), 1);
});

test('uncertain native upload continues in the same draft without resubmitting the file', async t => {
  fastPolling(t);
  const run = resumableBrowser({ pendingTransportFailure: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  assert.equal(session.resumable, true);
  assert.ok(session.mediaUpload?.pending);
  const previous = run.activity.length;
  run.finishPending();
  const result = await saveDraft(run.bridge, run.request, () => undefined, undefined, session);
  assert.equal(result.id, '123');
  assert.equal(run.activity[previous], 'read');
  assert.equal(run.activity.filter(item => item === 'create').length, 1);
  assert.equal(run.uploads(), 1);
  assert.equal(run.activity.filter(item => item === 'focus').length, 1, 'continuation keeps the existing native insertion state');
  assert.equal(session.resumable, false);
});

function layoutBrowser(inspect: (view: DraftSnapshot, index: number, timeout?: number) => void) {
  const run = resumableBrowser();
  const polls: number[] = [];
  const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
  const messages: string[] = [];
  const session: DraftSaveSession = {};
  const bridge: BrowserBridge = {
    ...run.bridge,
    async evaluate<T>(expression: string, timeout?: number) {
      const result = await run.bridge.evaluate<T>(expression);
      const view = result as DraftSnapshot;
      if (view.id && session.mediaUpload?.result && !session.media) {
        polls.push(Date.now());
        inspect(view, polls.length - 1, timeout);
      }
      return result;
    },
  };
  const save = () => saveDraft(bridge, session.layout ? undefined : run.request, message => messages.push(message),
    (event, details) => events.push({ event, details }), session);
  const reloads = () => run.activity.filter(action => action.includes('browser_navigate:https://x.com/compose/articles/edit/')).length;
  return { ...run, bridge, save, polls, events, messages, session, reloads };
}

test('layout recovers once from an incomplete binding, a slow editor, and a delayed record within one minute', async t => {
  fastPolling(t);
  const run = layoutBrowser((view, index, timeout) => {
    assert.equal(timeout, Math.max(1, 60_000 - index * 1000));
    if (!index) view.saved!.media = [];
    else if (index === 1) view.documentId = 'doc-1';
    else if (index < 34) view.content = null;
    else if (index < 42) view.saved = null;
    else if (index < 60) { view.content = null; view.pendingReason = 'body_pending'; }
  });
  assert.equal((await run.save()).id, '123');
  assert.deepEqual(run.polls.map(time => time - run.polls[0]!), Array.from({ length: 61 }, (_, i) => i * 1000));
  assert.equal(run.reloads(), 3);
  assert.equal(run.uploads(), 1);
  assert.equal(run.contentWrites(), 2);
  assert.equal(run.activity.filter(action => action === 'ArticleEntityUpdateTitle').length, 1);
  assert.equal(run.messages.filter(s => s.includes('自动重试排版')).length, 1);
  assert.equal(run.events.filter(item => item.event === 'layout-retry').length, 1);
  const states = run.events.filter(item => item.event === 'layout-state').map(item => item.details?.state);
  assert.deepEqual([...new Set(states)], ['binding_pending', 'reload_pending', 'editor_pending', 'record_pending', 'body_pending', 'ready']);
  assert.doesNotMatch(JSON.stringify(run.events), /saved-photo|photo.png|Body with a photo|Continue this article|https:|doc-1/);
});

test('layout polling includes slow reads and navigation in its one-minute budget', async t => {
  const advance = fastPolling(t);
  const run = layoutBrowser((view, index, timeout) => {
    if (!index) {
      view.saved!.media = [];
      advance(1600);
    } else if (index === 1) {
      assert.equal(timeout, 56_000);
      view.content = null;
      advance(400);
    } else assert.equal(timeout, 55_000);
  });
  const call = run.bridge.call;
  run.bridge.call = async (name, args, timeout) => {
    if (name === 'browser_navigate' && run.polls.length === 1) {
      assert.equal(timeout, 58_400);
      advance(2400);
    }
    return call(name, args, timeout);
  };
  await run.save();
  assert.deepEqual(run.polls.map(time => time - run.polls[0]!), [0, 4000, 5000]);
  assert.equal(run.uploads(), 1);
});

test('layout rechecks the same draft after an interrupted read without navigating blindly', async t => {
  fastPolling(t);
  for (const switched of [false, true]) {
    const run = layoutBrowser((view, index) => {
      if (!index) throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation');
      if (switched) view.id = '456';
    });
    if (switched) await assert.rejects(run.save(), /离开/);
    else await run.save();
    assert.equal(run.uploads(), 1);
    assert.equal(run.contentWrites(), switched ? 1 : 2);
    assert.equal(run.reloads(), switched ? 1 : 2);
    assert.equal(run.events.find(e => e.event === 'layout-retry')?.details?.action, 'wait');
  }
});

test('recovery navigation with a lost response waits for a fresh document without reloading again', async t => {
  fastPolling(t);
  const run = layoutBrowser((view, index) => {
    if (!index) view.saved!.media = [];
    if (index === 1) view.documentId = 'doc-1';
    if (index === 2) throw new Error('Cannot find context with specified id');
  });
  const call = run.bridge.call;
  run.bridge.call = async (name, args, timeout) => {
    const result = await call(name, args, timeout);
    if (name === 'browser_navigate' && run.polls.length === 1) throw new Error('page.goto: Timeout 30000ms exceeded.');
    return result;
  };
  await run.save();
  assert.equal(run.polls.length, 4);
  assert.equal(run.reloads(), 3);
  assert.equal(run.uploads(), 1);
  assert.equal(run.contentWrites(), 2);
  assert.equal(run.events.filter(e => e.event === 'layout-retry').length, 1);
});

test('a late result from the bridge cannot trigger a layout write after the deadline', async t => {
  const advance = fastPolling(t);
  const run = layoutBrowser((view, index) => {
    if (!index) view.saved!.media = [];
    else advance(59_100);
  });
  await assert.rejects(run.save(), /等待图片排版超时/);
  assert.equal(run.uploads(), 1);
  assert.equal(run.contentWrites(), 1);
  assert.ok(run.session.resumable && run.session.layout);
});

test('a visible but unreadable editor waits in place without discarding the page or changing drafts', async t => {
  fastPolling(t);
  const run = layoutBrowser((view, index) => {
    if (index >= 2) return;
    view.editorProbe = { candidates: 1, candidatesWithFiber: 1, draftEditors: 1, hasEditableContent: true };
    view.content = null;
    view.saved = null;
    view.pendingReason = 'record_pending';
    view.readIssue = 'X 已打开编辑器，尚未返回这篇草稿的保存记录。';
  });
  await run.save();
  assert.equal(run.reloads(), 2);
  assert.equal(run.uploads(), 1);
  assert.equal(run.polls.length, 3);
  assert.equal(run.events.find(item => item.event === 'layout-retry')?.details?.action, 'wait');
});

test('layout timeout keeps the confirmed images and lets manual retry finish without more submissions', async t => {
  fastPolling(t);
  let ready = false;
  const run = layoutBrowser(view => { if (!ready) view.content = null; });
  await assert.rejects(run.save(), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /等待图片排版超时：X 正文编辑器尚未加载完成/);
    assert.equal(classifyDiagnosticError(error).code, 'layout_timeout');
    return true;
  });
  assert.equal(run.polls.at(-1)! - run.polls[0]!, 60_000);
  assert.ok(run.session.resumable && run.session.layout && run.session.mediaUpload?.result);
  assert.equal(run.session.media, undefined);
  assert.equal(run.contentWrites(), 1);
  assert.equal(run.reloads(), 2);
  ready = true;
  await run.save();
  assert.equal(run.events.filter(item => item.event === 'layout-retry').length, 1);
  assert.equal(run.uploads(), 1);
  assert.equal(run.reloads(), 3);
  assert.equal(run.contentWrites(), 2);
  assert.equal(run.session.resumable, false);
});

test('conflicts before layout never trigger a reload, a title write, or an automatic retry', async t => {
  fastPolling(t);
  for (const change of ['draft', 'image', 'unrelated', 'body', 'title', 'cover', 'ambiguous'] as const) {
    const run = layoutBrowser(view => {
      if (change === 'draft') view.id = '456';
      if (change === 'image') view.saved!.media.push('unrelated');
      if (change === 'unrelated') view.saved!.media = ['unrelated'];
      if (change === 'body') (view.content as XContent).blocks[0]!.text = 'my edit';
      if (change === 'title') view.saved!.title = 'my title';
      if (change === 'cover') view.saved!.cover = 'other';
      if (change === 'ambiguous') view.editorProbe = { candidates: 2, candidatesWithFiber: 2, draftEditors: 2, hasEditableContent: true };
    });
    await assert.rejects(run.save(), /离开|数量|图片编号|正文已变化|标题|封面|多个正文编辑器/);
    assert.equal(run.reloads(), 1);
    assert.equal(run.contentWrites(), 1);
    assert.equal(run.uploads(), 1);
    assert.equal(run.activity.includes('ArticleEntityUpdateTitle'), false);
    assert.equal(run.events.some(e => e.event === 'layout-retry'), false);
  }
});

test('a failed reload after confirmation resumes layout without original files or another upload', async t => {
  fastPolling(t);
  const run = resumableBrowser();
  let reloads = 0, interrupted = false;
  const bridge: BrowserBridge = {
    ...run.bridge,
    async call(name, args) {
      const value = await run.bridge.call(name, args);
      if (name === 'browser_navigate' && String(args.url).includes('/edit/') && ++reloads === 2) {
        interrupted = true;
        throw new Error('reload disconnected');
      }
      return value;
    },
    async evaluate<T>(expression: string) {
      const result = await run.bridge.evaluate<T>(expression);
      const view = result as DraftSnapshot;
      if (view?.content) {
        view.editorKind = interrupted ? 'draft-js' : 'lexical';
        if (run.uploads() && !view.upload && !interrupted) view.saved!.media = [];
        for (const entry of (view.content as XContent).entity_map) {
          const items = entry.value.data.mediaItems as Array<{localMediaId?: string}> | undefined;
          if (items?.[0]) delete items[0].localMediaId;
        }
      }
      return result;
    },
  };
  const session: DraftSaveSession = {};
  await assert.rejects(saveDraft(bridge, run.request, () => {}, undefined, session), /reload disconnected/);
  assert.equal(session.media, undefined);
  assert.ok(session.resumable && session.mediaUpload?.result && session.layout);
  assert.doesNotMatch(JSON.stringify(session.layout), /base64|aW1hZ2U=/);
  const after = run.activity.length;
  assert.equal((await saveDraft(bridge, undefined, () => {}, undefined, session)).id, '123');
  assert.equal(run.uploads(), 1);
  assert.equal(reloads, 3);
  assert.equal(run.contentWrites(), 2);
  assert.equal(run.activity.slice(after).some(a => ['upload','create','focus'].includes(a)), false);
  assert.doesNotMatch(JSON.stringify(session.submittedContent), /local_media_id|entity_key/);
  assert.equal(session.resumable, false);
});

test('layout without files cannot create a draft, substitute another source, or overwrite edits', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(saveDraft(run.bridge, run.request, () => {}, undefined, session), /保存进度已保留/);
  const after = run.activity.length;
  for (const kind of ['missing', 'other', 'source']) {
    const progress = structuredClone(session);
    if (kind === 'missing') delete progress.draft;
    if (kind === 'other') progress.mediaUpload!.articleId = '456';
    if (kind === 'source') progress.mediaUpload!.result![0]!.source = 'other.png';
    await assert.rejects(saveDraft(run.bridge, undefined, () => {}, undefined, progress), /记录不一致/);
  }
  assert.equal(run.activity.length, after);
  run.editBody();
  await assert.rejects(saveDraft(run.bridge, undefined, () => {}, undefined, session), /正文已改变/);
  assert.deepEqual(run.activity.slice(after), ['read']);
});

test('failed final writes continue the same draft and reuse refreshed media identities', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /保存进度已保留，可继续当前草稿/);
  assert.equal(session.draft?.id, '123');
  assert.ok(session.mediaUpload?.result);
  assert.ok(session.media);
  assert.equal(session.resumable, true);
  const retryStart = run.activity.length;
  assert.equal((await saveDraft(run.bridge, run.request, () => undefined, undefined, session)).id, '123');
  assert.equal(run.activity[retryStart], 'read');
  assert.equal(run.activity.filter(item => item === 'create').length, 1);
  assert.equal(run.uploads(), 1);
  assert.equal(run.activity.filter(item => item === 'browser_navigate:https://x.com/compose/articles').length, 1);
  assert.ok(run.finalReads() >= 2);
  assert.equal(session.resumable, false);
});

test('changed article, image or cover rejects continuation before any browser operation', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  for (const change of [
    (request: DraftRequest) => { request.title = 'Changed'; },
    (request: DraftRequest) => { request.images[0]!.base64 = 'Y2hhbmdlZA=='; },
    (request: DraftRequest) => { request.cover = request.images[0]; },
  ]) {
    const request = structuredClone(run.request);
    change(request);
    const previous = run.activity.length;
    await assert.rejects(() => saveDraft(run.bridge, request, () => undefined, undefined, session), /文章、图片或封面已改变/);
    assert.equal(run.activity.length, previous);
    assert.equal(session.resumable, false);
  }
});

test('continuation never navigates or writes when the browser left the saved draft', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  run.leavePage();
  const previous = run.activity.length;
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /浏览器已离开本次草稿/);
  assert.deepEqual(run.activity.slice(previous), ['read']);
  assert.equal(session.resumable, true);
});

test('completed uploads cannot overwrite body edits made after a failure', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  run.editBody();
  const previous = run.activity.length;
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /X 草稿正文已改变或无法核对/);
  assert.deepEqual(run.activity.slice(previous), ['read']);
  assert.equal(session.resumable, false);
});

for (const change of ['text', 'title', 'cover', 'after-title', 'style'] as const) {
  test('protect manual changes before reload or the final write: ' + change, async t => {
    fastPolling(t);
    const run = resumableBrowser();
    const bridge: BrowserBridge = {
      ...run.bridge,
      async evaluate<T>(expression: string): Promise<T> {
        const result = await run.bridge.evaluate<T>(expression);
        if (run.activity.at(-1) !== 'read' || !run.uploads()) return result;
        const view = result as DraftSnapshot;
        if (change === 'title') view.saved!.title = 'Changed in X';
        if (change === 'cover') view.saved!.cover = 'other-cover';
        const first = (view.content as XContent).blocks[0]!;
        if (change === 'text' || (change === 'after-title' && view.saved?.title)) first.text = 'New text in X';
        if (change === 'style') first.inline_style_ranges = [{ style: 'Italic', offset: 0, length: 1 }];
        return result;
      },
    };
    const session: DraftSaveSession = {};
    await assert.rejects(saveDraft(bridge, run.request, () => {}, undefined, session), /正文|标题|封面|斜体/);
    assert.equal(run.contentWrites(), 1);
    assert.equal(run.uploads(), 1);
    assert.equal(session.resumable, false);
    assert.equal(run.activity.filter(action => action.includes('browser_navigate:https://x.com/compose/articles/edit/')).length, 1);
    assert.equal(run.activity.includes('ArticleEntityUpdateTitle'), change === 'after-title');
  });
}

test('missing table markers are reported only after saved media are bound, including a read-only retry', async t => {
  fastPolling(t);
  let bound = false;
  const run = resumableBrowser({ verify(view) {
    const body = view.content as XContent;
    const entity = body.entity_map.find(e => e.value.type === 'MARKDOWN')!;
    entity.value.data.markdown = '| Step | Action |\n| --- | --- |\n| Find | A |\n| Test | B |';
    if (!bound) view.saved!.media = [];
  } });
  run.request.blocks.unshift({ type: 'markdown', markdown: '| Step | Action |\n|------|------|\n| 1. Find | A |\n| 2. Test | B |' });
  const session: DraftSaveSession = {};
  await assert.rejects(saveDraft(run.bridge, run.request, () => {}, undefined, session), /正文图片没有完整绑定/);
  assert.ok(session.pendingVerification);
  const start = run.activity.length;
  bound = true;
  const result = await saveDraft(run.bridge, undefined, () => {}, undefined, session);
  assert.equal(result.warning, '草稿已保存。1 张正文图片已核对。请检查第 1 张表格中的编号。');
  assert.deepEqual(run.activity.slice(start), ['read']);
  assert.equal(session.resumable, false);
  assert.equal(run.uploads(), 1);
});

test('completed media without a verifiable body snapshot cannot continue', async t => {
  fastPolling(t);
  const run = resumableBrowser({ failTitle: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  delete session.knownContent;
  delete session.submittedContent;
  const previous = run.activity.length;
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /请先检查草稿后另存/);
  assert.deepEqual(run.activity.slice(previous), ['read']);
  assert.equal(session.resumable, false);
});

test('continuation accepts a submitted final body when its mutation response was lost', async t => {
  fastPolling(t);
  const run = resumableBrowser({ contentResponseFailure: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /保存正文失败/);
  assert.ok(session.knownContent);
  assert.ok(session.submittedContent);
  assert.equal((await saveDraft(run.bridge, run.request, () => undefined, undefined, session)).id, '123');
  assert.equal(run.activity.filter(item => item === 'create').length, 1);
  assert.equal(run.uploads(), 1);
  assert.equal(session.resumable, false);
});

test('lost seed mutation response is verified after reload without repeating the seed write', async t => {
  fastPolling(t);
  const run = resumableBrowser({ seedResponseFailure: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /保存正文失败/);
  assert.equal(run.uploads(), 0);
  assert.equal(session.resumable, true);
  assert.ok(session.seedContent);
  assert.equal((await saveDraft(run.bridge, run.request, () => undefined, undefined, session)).id, '123');
  assert.equal(run.contentWrites(), 2, 'one seed and one final content mutation');
  assert.equal(run.uploads(), 1);
});

test('changed body after a lost seed response is rejected before navigation or another write', async t => {
  fastPolling(t);
  const run = resumableBrowser({ seedResponseFailure: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session));
  run.editBody();
  const previous = run.activity.length;
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /X 草稿正文已改变或无法核对/);
  assert.deepEqual(run.activity.slice(previous), ['read']);
  assert.equal(run.uploads(), 0);
  assert.equal(run.contentWrites(), 1);
});

test('a failed seed save can retry only while the original draft remains empty', async t => {
  fastPolling(t);
  const run = resumableBrowser({ seedResponseFailure: true, seedNotSaved: true });
  const session: DraftSaveSession = {};
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /保存正文失败/);
  assert.equal(run.uploads(), 0);
  assert.equal((await saveDraft(run.bridge, run.request, () => undefined, undefined, session)).id, '123');
  assert.equal(run.contentWrites(), 3, 'the rejected seed, safe seed retry and final body');
  assert.equal(run.uploads(), 1);
});

test('final verification accepts a slow editor after 30 seconds without another reload', async t => {
  fastPolling(t);
  const polls: number[] = [];
  const run = resumableBrowser({ verify(view) {
    polls.push(Date.now());
    if (polls.length <= 42) { view.content = null; view.saved = null; }
  } });
  const events: unknown[] = [];
  await saveDraft(run.bridge, run.request, () => {}, (event, details) => events.push([event, details]));
  assert.equal(polls.length, 43);
  assert.equal(polls.at(-1)! - polls[0]!, 42_000);
  assert.equal(run.uploads(), 1);
  assert.equal(run.activity.filter(action => action.includes('browser_navigate:https://x.com/compose/articles/edit/')).length, 2);
  assert.match(JSON.stringify(events), /draft-verification-state.*"editorReady":false.*"editorReady":true.*draft-verified.*"action":"editor"/);
  assert.doesNotMatch(JSON.stringify(events), /Body with a photo|Continue this article|saved-photo|photo.png/);
});

test('verification timeout, missing bindings and a later success only read the same draft', async t => {
  fastPolling(t);
  let pending = true, polls = 0;
  const run = resumableBrowser({ verify(view) {
    polls++;
    if (pending) { view.content = null; view.saved = null; }
    else if (polls <= 120) view.saved!.media = [];
  } });
  const session: DraftSaveSession = {};
  const retry = () => saveDraft(run.bridge, undefined, () => {}, undefined, session);
  await assert.rejects(saveDraft(run.bridge, run.request, () => {}, undefined, session), /核验已保存草稿超时.*保存记录/);
  assert.equal(polls, 60);
  assert.ok(session.resumable && session.pendingVerification);
  const start = run.activity.length;
  pending = false;
  await assert.rejects(retry, /正文图片没有完整绑定/);
  assert.ok(session.resumable && session.pendingVerification);
  assert.equal((await retry()).id, '123');
  assert.deepEqual(run.activity.slice(start), Array(61).fill('read'));
  assert.equal(run.uploads(), 1);
  assert.equal(session.resumable, false);
  assert.equal(session.pendingVerification, undefined);
});

test('a stale document, a changed draft and an edited body cannot pass read-only verification', async t => {
  fastPolling(t);
  let stale = true;
  const run = resumableBrowser({ verify(view) { if (stale) view.documentId = 'doc-1'; } });
  const session: DraftSaveSession = {};
  await assert.rejects(saveDraft(run.bridge, run.request, () => {}, undefined, session), /尚未完成刷新/);
  const start = run.activity.length;
  stale = false;
  run.editBody();
  await assert.rejects(saveDraft(run.bridge, undefined, () => {}, undefined, session), /段落数量不一致/);
  run.leavePage();
  await assert.rejects(saveDraft(run.bridge, undefined, () => {}, undefined, session), /浏览器已离开/);
  assert.deepEqual(run.activity.slice(start), Array(61).fill('read'));
  await assert.rejects(saveDraft(run.bridge, { ...run.request, title: 'changed' }, () => {}, undefined, session), /文章、图片或封面已改变/);
  assert.equal(run.activity.length, start + 61);
});

test('an existing draft without saved progress cannot be replayed', async t => {
  fastPolling(t);
  const run = resumableBrowser();
  const session: DraftSaveSession = { draft: { id: '123', url: 'https://x.com/compose/articles/edit/123' } };
  await assert.rejects(() => saveDraft(run.bridge, run.request, () => undefined, undefined, session), /没有可继续的保存进度/);
  assert.deepEqual(run.activity, ['read']);
});
