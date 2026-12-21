import type { App } from 'obsidian';
import { BUILD_ID } from './build';
import { FormattingMismatchError } from './browser/formatting';

type Detail = string | number | boolean | null;
interface Entry { time: string; event: string; details: Record<string, Detail>; }
const MAX_BYTES = 128 * 1024;
const MAX_ENTRIES = 1000;
// A save can include several 60-second waits and retries. Keep their timeline
// together, with a separate hard limit for long-running save dialogs.
const SAVE_LIMIT = 16;
class History {
  entries: Entry[] = [];
  serialized: string[] = [];
  bytes = 0;
  attempts = 0;
  constructor(readonly limit = 1) {}
}
const encoder = new TextEncoder();
const STRING_FIELDS = new Set(['stage', 'operation', 'tool', 'code', 'reason', 'mime', 'kind', 'state', 'status', 'version', 'build', 'nodeVersion', 'mcpVersion', 'type', 'action', 'format']);
const PRIVATE_KEY = /token|secret|password|authorization|cookie|header|base64|payload|filename|filepath/i;

export function sanitizeDiagnostic(value: string): string {
  if (/\b(?:token|password|secret|cookie|authorization|api[-_]?key)\b["']?\s*[:=]|bearer\s+|data:[^,]*;base64,/i.test(value)) return '[敏感信息已隐藏]';
  return value.replace(/https?:\/\/[^\s<>"']+/gi, address => {
    try { return `${new URL(address).origin}/[地址已简化]`; } catch { return '[地址已隐藏]'; }
  }).replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n]*/gi, '[文件路径已隐藏]')
    .replace(/\/(?:Users|home|tmp|var|private|opt)\/[^\r\n]*/g, '[文件路径已隐藏]')
    .replace(/[a-z\d_+/=-]{32,}/gi, '[长值已隐藏]')
    .replace(/[\r\n\t]+/g, ' ').slice(0, 240);
}

function safeDetails(input: Record<string, Detail>): Record<string, Detail> {
  const result: Record<string, Detail> = {};
  for (const [key, value] of Object.entries(input).slice(0, 32)) {
    if (!/^[a-z][a-z\d_]{0,47}$/i.test(key) || PRIVATE_KEY.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    else if (typeof value === 'boolean' || value === null) result[key] = value;
    else if (typeof value === 'string' && STRING_FIELDS.has(key)) result[key] = sanitizeDiagnostic(value);
  }
  return result;
}

/** Error messages can contain article data or credentials; only return known categories. */
export function classifyDiagnosticError(error: unknown): { code: string; reason: string; httpStatus?: number; count?: number } {
  if (error instanceof FormattingMismatchError) return { code: 'formatting_mismatch', reason: '草稿文字样式或链接与原文不一致' };
  let message = '';
  try { message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''; } catch { /* Do not inspect arbitrary error objects. */ }
  const createCount = /未找到唯一的新建文章入口（找到 (\d+) 个）/.exec(message)?.[1]
    ?? /MXP_CREATE_AMBIGUOUS:\s*找到 (\d+) 个新建文章入口/.exec(message)?.[1];
  if (createCount !== undefined) {
    const count = Number(createCount);
    return { code: count > 1 ? 'create_entry_ambiguous' : 'create_entry_missing', reason: count > 1 ? '页面存在多个新建文章入口，尚未创建草稿' : '尚未找到新建文章入口', count };
  }
  const categories: Array<[RegExp, string, string]> = [
    [/ReadBuffer exceeded maximum size|MCP_MESSAGE_TOO_LARGE/, 'transport_message_too_large', '浏览器连接消息超过 MCP 缓冲区限制'],
    [/Connection closed|MCP_CONNECTION_CLOSED|\bEPIPE\b|Not connected/i, 'transport_closed', '浏览器连接中断，操作未完成'],
    [/X 文章列表尚未加载完成/, 'create_list_loading', 'X 文章列表加载超时'],
    [/未找到新建文章入口/, 'create_entry_missing', '未识别到可用的新建文章入口'],
    [/\bReferenceError:/, 'page_script_reference', '浏览器脚本引用了不可用的对象'],
    [/\bSyntaxError:/, 'page_script_syntax', '浏览器脚本语法不受支持'],
    [/\bTypeError:/, 'page_script_type', '浏览器页面数据与预期格式不一致'],
    [/图片尚未提交。已等待 60 秒/, 'media_picker_timeout', '等待 X 正文图片入口超时，当前图片尚未提交'],
    [/图片绑定.*超时|image.*bind.*time/i, 'media_bind_timeout', '等待图片绑定超时'],
    [/MXP_MEDIA_UPLOAD_TIMEOUT|图片上传.*(?:超时|timeout)|mediaId timeout|image.*upload.*time/i, 'media_upload_timeout', '等待确认图片上传结果超时'],
    [/MXP_MEDIA_IDENTITY_AMBIGUOUS|multiple new media identities|图片标识对应不同来源|无法唯一对应上传图片/, 'media_identity_ambiguous', '图片已出现在编辑器，但无法唯一确认本次上传对应的图片'],
    [/MXP_MEDIA_STATE_UNSTABLE/, 'media_state_unstable', '已确认图片的编辑器状态尚未恢复或保存绑定未完成'],
    [/MXP_RELOCATION_UNSTABLE|保存后图片(?:占位符重新出现|位置发生变化)|图片位置尚未稳定/, 'media_relocation_unstable', '尚未确认 X 草稿中的图片排版'],
    [/unref is not a function/i, 'transport_timer', '浏览器连接关闭时出现计时器兼容错误'],
    [/token|连接凭据|authentication|unauthori[sz]ed/i, 'connection_auth', '浏览器连接凭据未通过验证或连接未就绪'],
    [/登录|log.?in|sign.?in/i, 'login_required', 'X 登录状态需要检查'],
    [/MXP_PAGE_CHANGED|页面已离开|浏览器已离开/i, 'page_changed', '页面离开了本次草稿'],
    [/等待图片排版超时/, 'layout_timeout', '等待 X 排版数据超时，已保留上传结果'],
    [/X 草稿页尚未完成刷新/, 'verification_reload_pending', '等待原草稿刷新后重新读取'],
    [/X 编辑器中第 \d+ 张表格/, 'verification_table_mismatch', '编辑器表格与保存记录不一致'],
    [/X 编辑器中第 \d+ 个代码块/, 'verification_code_mismatch', '编辑器代码块与保存记录不一致'],
    [/X 编辑器已加载，|X 编辑器显示的图片与草稿记录/, 'verification_content_mismatch', '编辑器显示的内容与草稿记录不一致'],
    [/尚未返回这篇草稿的保存记录/, 'verification_record_pending', '未能读取 X 的草稿保存记录'],
    [/X 正文编辑器尚未加载/, 'verification_editor_pending', '暂时无法读取 X 正文编辑器'],
    [/X 草稿正文尚未加载完成/, 'verification_body_pending', '暂时无法读取 X 草稿正文'],
    [/正文图片没有完整绑定/, 'verification_binding_pending', '草稿记录中仍有正文图片未绑定'],
    [/核验已保存草稿超时.*不一致/, 'verification_mismatch', '核对时发现草稿与提交内容不一致'],
    [/超时|time.?out|timed out/i, 'timeout', '操作等待超时'],
    [/核对|不一致|verify|mismatch/i, 'verification_failed', '保存结果核对未通过'],
    [/图片|image|media/i, 'media_error', '图片读取、上传或绑定未完成'],
    [/node\.js|playwright mcp|缺少必要工具|运行环境/i, 'runtime_unavailable', '本地浏览器运行环境未就绪'],
    [/network|fetch|网络|ECONN|ENOTFOUND/i, 'network_error', '网络请求未完成'],
    [/停用|取消|abort|cancel/i, 'cancelled', '操作已取消'],
  ];
  const match = categories.find(([pattern]) => pattern.test(message));
  const http = /\b(?:HTTP|status)\s*[:=(]?\s*([1-5]\d{2})\b/i.exec(message);
  return {
    code: match?.[1] ?? 'operation_failed', reason: match?.[2] ?? '操作未完成；请结合此前阶段和状态排查',
    ...(http?.[1] ? { httpStatus: Number(http[1]) } : {}),
  };
}

/** Local, bounded diagnostics. Storage failures never reject the caller's operation. */
export class DiagnosticLog {
  readonly build = BUILD_ID;
  private history = new History();
  private saves = new WeakMap<object, History>();
  private revision = 0;
  private pending: ReturnType<typeof setTimeout> | undefined;
  private writes: Promise<void> = Promise.resolve();
  private directory: string | undefined;
  private file: string | undefined;

  constructor(private app: App, pluginDir: string, readonly version = 'development') {
    const path = pluginDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (path && !path.startsWith('/') && !path.includes(':') && !path.split('/').some(part => part === '..' || part === '.')) {
      this.directory = `${path}/logs`;
      this.file = `${this.directory}/latest.log`;
    }
  }

  async init(): Promise<void> {
    const revision = this.revision;
    if (!this.file) return;
    try {
      const adapter = this.app.vault.adapter;
      const info = await adapter.stat(this.file);
      if (!info || info.type !== 'file' || info.size > MAX_BYTES * SAVE_LIMIT) return;
      const text = await adapter.read(this.file);
      if (revision !== this.revision) return;
      this.history = new History(SAVE_LIMIT);
      for (const line of text.split('\n').slice(-MAX_ENTRIES * SAVE_LIMIT - 1)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as Partial<Entry>;
          if (typeof entry.time !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(entry.time) || typeof entry.event !== 'string') continue;
          if (!entry.details || typeof entry.details !== 'object' || Array.isArray(entry.details)) continue;
          this.append({ time: entry.time, event: sanitizeDiagnostic(entry.event).slice(0, 100), details: safeDetails(entry.details) });
        } catch { /* Ignore malformed or foreign log entries. */ }
      }
    } catch { /* Diagnostics are best effort. */ }
  }

  start(operation: 'save' | 'connection', session?: object): void {
    // Only the dialog's in-memory session associates attempts. Never log an
    // article ID, title, filename or fingerprint to correlate retries.
    if (operation === 'save' && session) {
      this.history = this.saves.get(session) ?? new History(SAVE_LIMIT);
      this.saves.set(session, this.history);
    } else this.history = new History();
    this.record('operation.started', { operation, attempt: ++this.history.attempts, version: this.version, build: this.build });
  }

  record(event: string, details: Record<string, Detail> = {}): void {
    try {
      ++this.revision;
      this.append({ time: new Date().toISOString(), event: sanitizeDiagnostic(event).slice(0, 100), details: safeDetails(details) });
      if (this.pending === undefined) this.pending = setTimeout(() => { this.pending = undefined; void this.flush(); }, 300);
    } catch { /* A diagnostic event must not interrupt a save. */ }
  }

  fail(stage: string, error: unknown): void {
    this.record('operation.failed', { stage, ...classifyDiagnosticError(error) });
  }

  text(): string {
    return this.history.entries.map(entry => {
      const details = Object.entries(entry.details).map(([key, value]) => `${key}=${String(value)}`).join(' ');
      return `${entry.time} ${entry.event}${details ? ` | ${details}` : ''}`;
    }).join('\n');
  }

  flush(): Promise<void> {
    if (this.pending !== undefined) clearTimeout(this.pending);
    this.pending = undefined;
    const directory = this.directory;
    const file = this.file;
    if (!directory || !file) return Promise.resolve();
    const { serialized } = this.history;
    const text = serialized.length ? `${serialized.join('\n')}\n` : '';
    this.writes = this.writes.then(async () => {
      const adapter = this.app.vault.adapter;
      if (!await adapter.exists(directory)) await adapter.mkdir(directory);
      await adapter.write(file, text);
    }).catch(() => undefined);
    return this.writes;
  }

  async clear(): Promise<void> {
    ++this.revision;
    this.history = new History();
    this.saves = new WeakMap();
    await this.flush();
  }

  private append(entry: Entry): void {
    const line = JSON.stringify(entry);
    const history = this.history;
    history.entries.push(entry);
    history.serialized.push(line);
    history.bytes += encoder.encode(`${line}\n`).byteLength;
    while (history.entries.length > MAX_ENTRIES * history.limit || history.bytes > MAX_BYTES * history.limit) {
      // Keep attempt boundaries and errors when dropping repetitive tool probes.
      const index = history.entries.findIndex(item => !item.event.startsWith('operation.') && item.event !== 'failure');
      const drop = Math.max(0, index);
      history.entries.splice(drop, 1);
      const [discarded] = history.serialized.splice(drop, 1);
      if (discarded !== undefined) history.bytes -= encoder.encode(`${discarded}\n`).byteLength;
    }
  }
}
