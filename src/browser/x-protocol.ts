import type { XContent } from '../model';
import type { RenderedMarkdown } from './x-lexical';
import { markdownPreview, tableSource } from '../content/article';
import { linkMismatch, styleMismatch, type EntitySignature } from './formatting';

type RecordValue = Record<string, unknown>;
interface ComparableBlock { type: string; text: string; styles: string[]; entities: EntitySignature[]; }

function object(value: unknown, context: string): RecordValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${context}格式无效。`);
  return value as RecordValue;
}

function list(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${context}列表缺失。`);
  return value as unknown[];
}

function string(value: unknown, context: string): string {
  if (typeof value !== 'string') throw new Error(`${context}必须是文字。`);
  return value;
}

/** Reject both transport failures and GraphQL failures hidden behind HTTP 200. */
export function verifyMutation(response: unknown, operation: string): void {
  const result = object(response, operation);
  if (typeof result.status !== 'number' || !Number.isInteger(result.status) || result.status < 200 || result.status >= 300) {
    throw new Error(`${operation}失败：HTTP ${String(result.status)}。`);
  }
  const body = object(result.body, `${operation}响应`);
  if (body.errors !== undefined && body.errors !== null && (!Array.isArray(body.errors) || body.errors.length > 0)) {
    const first = Array.isArray(body.errors) ? body.errors[0] as unknown : body.errors;
    const message = first && typeof first === 'object' && 'message' in first ? String(first.message).slice(0, 300) : '未知 GraphQL 错误';
    throw new Error(`${operation}失败：${message}`);
  }
  const data = object(body.data, `${operation}结果`);
  if (!Object.values(data).some(value => value !== null && value !== undefined)) throw new Error(`${operation}未返回有效保存结果。`);
}

function bounds(value: RecordValue, text: string): [number, number] {
  const start = value.offset, length = value.length;
  if (typeof start !== 'number' || typeof length !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || start + length > text.length) {
    throw new Error('正文的文字范围无效。');
  }
  return [start, start + length];
}

function mediaId(value: unknown): string {
  if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length === 0) throw new Error('图片 ID 缺失。');
  return String(value);
}

export function contentMediaIds(content: unknown): string[] {
  const value = object(content, '正文');
  const result: string[] = [];
  for (const entry of list(value.entity_map, '实体')) {
    const entity = object(object(entry, '实体项').value, '实体');
    if (entity.type !== 'MEDIA') continue;
    const data = object(entity.data, '图片');
    for (const item of list(data.media_items ?? data.mediaItems, '图片')) {
      const media = object(item, '图片');
      result.push(mediaId(media.media_id ?? media.mediaId));
    }
  }
  return result;
}

/** X imports raw ranges in Unicode code points. The editor and our snapshots
 * use UTF-16, so convert both ends only when building a mutation payload. */
export function toXContentState(content: XContent): XContent {
  const blocks = content.blocks.map(block => {
    if ((!block.inline_style_ranges.length && !block.entity_ranges.length) || !/[\u{10000}-\u{10ffff}]/u.test(block.text)) return block;
    const positions = [0];
    let units = 0, points = 0;
    for (const character of block.text) {
      units += character.length;
      positions[units] = ++points;
    }
    function convert<T extends { offset: number; length: number }>(range: T): T {
      const start = positions[range.offset], end = positions[range.offset + range.length];
      if (start === undefined || end === undefined || end <= start) throw new Error('文字格式或链接的范围无效。');
      return { ...range, offset: start, length: end - start };
    }
    return { ...block, inline_style_ranges: block.inline_style_ranges.map(convert), entity_ranges: block.entity_ranges.map(convert) };
  });
  return { ...content, blocks };
}

function comparable(content: unknown): ComparableBlock[] {
  const value = object(content, '正文');
  const entities = new Map<string, RecordValue>();
  for (const item of list(value.entity_map, '实体')) {
    const entry = object(item, '实体项');
    const key = String(entry.key);
    if (entities.has(key)) throw new Error('实体键重复。');
    entities.set(key, object(entry.value, '实体内容'));
  }
  const blocks = list(value.blocks, '段落').map(item => {
    const block = object(item, '段落');
    const text = string(block.text, '正文文字');
    const type = string(block.type, '段落类型');
    // Compare style coverage per UTF-16 code unit, allowing Draft to split ranges.
    const coverage = Array.from({ length: text.length }, () => new Set<string>());
    for (const item of list(block.inline_style_ranges, '样式')) {
      const range = object(item, '样式范围');
      const [start, end] = bounds(range, text);
      const style = string(range.style, '样式名称').toUpperCase();
      for (let position = start; position < end; position++) coverage[position]?.add(style);
    }
    const signatures: EntitySignature[] = [];
    for (const item of list(block.entity_ranges, '实体范围')) {
      const range = object(item, '实体范围');
      const [start, end] = bounds(range, text);
      const entity = entities.get(String(range.key));
      if (!entity) throw new Error('正文引用了不存在的实体。');
      const kind = string(entity.type, '实体类型').toUpperCase();
      if (kind === 'TWEMOJI' && type !== 'atomic') continue;
      const data = object(entity.data, '实体数据');
      let payload: unknown;
      switch (kind) {
        case 'LINK': payload = string(data.url, '链接'); break;
        case 'MARKDOWN': payload = string(data.markdown, '代码或表格'); break;
        case 'MEDIA': {
          const items = list(data.media_items ?? data.mediaItems, '图片');
          if (!items.length) throw new Error('图片实体为空。');
          payload = items.map(item => { const media = object(item, '图片'); return mediaId(media.media_id ?? media.mediaId); });
          break;
        }
        default: throw new Error(`无法核验实体类型 ${kind}。`);
      }
      signatures.push([start, end, kind, payload]);
    }
    if (type === 'atomic' && signatures.length === 0) throw new Error('原子段落缺少图片、代码或表格。');
    signatures.sort((a, b) => a[0] - b[0] || a[1] - b[1] || JSON.stringify(a).localeCompare(JSON.stringify(b)));
    // X saves an isolated unformatted line break as an empty paragraph.
    // Preserve its position and all breaks inside text or code.
    const blank = type === 'unstyled' && /^\r?\n$/.test(text) && !signatures.length && coverage.every(styles => !styles.size);
    return { type, text: blank ? '' : text, styles: blank ? [] : coverage.map(styles => [...styles].sort().join(',')), entities: signatures };
  });
  // Draft appends an empty caret paragraph after atomic blocks.
  while (blocks.length > 1) {
    const end = blocks.at(-1);
    if (!end || end.type !== 'unstyled' || end.text || end.entities.length || end.styles.length) break;
    blocks.pop();
  }
  if (!blocks.length) throw new Error('没有可核验的正文段落。');
  return blocks;
}

export interface ContentCheck {
  phase: 'import' | 'protect' | 'review';
  renderedMarkdown?: RenderedMarkdown[];
  warnings?: Set<string>;
  sourceLines?: Array<number | undefined>;
}

function extraAutoLink([start, end, kind, url]: EntitySignature, original: ComparableBlock): boolean {
  return kind === 'LINK' && typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url) &&
    url === original.text.slice(start, end) && !original.entities.some(([a, b]) => a < end && b > start);
}

function lostMarker(before: string, after: string): boolean {
  return /^\d{1,9}\. \S/.test(before) && before.slice(before.indexOf(' ') + 1) === after;
}

function tableWarning(index: number): string {
  return '请检查第 ' + index + ' 张表格中的编号。';
}

/** Keep link targets and inline markup intact. An ordered-list prefix can
 * disappear when Lexical serializes its list nodes, never change its value. */
function sameTable(before: string, after: string, index: number, check?: ContentCheck): boolean {
  const a = tableSource(before), b = tableSource(after);
  if (!a || !b || a.rows.length !== b.rows.length || JSON.stringify(a.alignment) !== JSON.stringify(b.alignment)) return false;
  let dropped = false;
  for (const [row, cells] of a.rows.entries()) {
    const current = b.rows[row];
    if (!current || current.length !== cells.length) return false;
    for (const [col, text] of cells.entries()) {
      if (text === current[col]) continue;
      if (!check || !row || !lostMarker(text, current[col]!)) return false;
      dropped = true;
    }
  }
  if (dropped) check?.warnings?.add(tableWarning(index));
  return true;
}

/** A review must check all remaining text, links, code and images even if it
 * has already found a recoverable formatting difference. */
export function verifyContent(expected: XContent, actual: unknown, check?: ContentCheck): void {
  if (check?.renderedMarkdown?.length) {
    // Also compare with the original: a lost prefix in the saved Markdown
    // must not conceal an edited number in the live list.
    const issue = markdownIssue(expected, check.renderedMarkdown, check);
    if (issue) throw new Error(issue);
  }
  const left = comparable(expected), right = comparable(actual);
  let tables = 0;
  if (left.length !== right.length) throw new Error(`正文段落数量不一致：${left.length} / ${right.length}。`);
  for (let index = 0; index < left.length; index++) {
    const before = left[index], after = right[index];
    if (!before || !after) throw new Error('正文段落缺失。');
    const label = `第 ${index + 1} 段`;
    if (before.type !== after.type) throw new Error(`${label}类型不一致。`);
    if (before.text !== after.text) throw new Error(`${label}完整文字不一致。`);
    const position = before.styles.findIndex((style, i) => style !== after.styles[i]);
    if (position >= 0) {
      if (!check || check.phase === 'protect') throw styleMismatch(index, before.text, before.styles, after.styles, position);
      const line = check.sourceLines?.[index];
      const where = line ? '原文第 ' + line + ' 行附近' : '正文第 ' + (index + 1) + ' 段';
      check.warnings?.add('请检查' + where + '的文字样式。');
    }
    if (before.type !== 'atomic') after.entities = after.entities.filter(entity => !extraAutoLink(entity, before));
    for (let i = 0; i < Math.max(before.entities.length, after.entities.length); i++) {
      const expected = before.entities[i], actual = after.entities[i];
      if (expected?.[2] === 'MARKDOWN' && typeof expected[3] === 'string') {
        if (markdownPreview(expected[3])?.kind === 'table') tables++;
        if (actual?.[2] === 'MARKDOWN' && typeof actual[3] === 'string' &&
            expected[0] === actual[0] && expected[1] === actual[1] &&
            expected[3] !== actual[3] && sameTable(expected[3], actual[3], tables, check)) continue;
      }
      if (JSON.stringify(expected) === JSON.stringify(actual)) continue;
      if (before.type !== 'atomic' && (!expected || expected[2] === 'LINK') && (!actual || actual[2] === 'LINK')) {
        throw linkMismatch(index, before.text, expected, actual);
      }
      throw new Error(`${label}链接、图片、代码或表格不一致。`);
    }
  }
}

export interface DraftSnapshot {
  url: string;
  id: string | null;
  documentId?: string;
  editorKind?: 'lexical' | 'draft-js';
  readIssue?: string;
  pendingReason?: 'record_pending' | 'body_pending' | 'cover_pending' | 'media_pending';
  renderedMarkdown?: RenderedMarkdown[];
  batchSupported?: boolean;
  previewsReady?: boolean;
  upload?: {
    state: 'submitted' | 'rejected' | 'missing';
    /** Native upload IDs in input File order, never album or completion order. */
    fileIds?: Array<string | null>;
  };
  content: unknown | null;
  editorProbe?: { candidates: number; candidatesWithFiber: number; draftEditors: number; hasEditableContent: boolean };
  titleInputs: string[];
  saved: { title: string; cover: string | null; media: string[]; contentState?: unknown } | null;
}

/** Read Markdown in block order. X can reorder the entity map after uploading. */
export function markdownIssue(body: XContent, rendered: RenderedMarkdown[], source?: ContentCheck): string | undefined {
  const entities = new Map(body.entity_map.map(item => [String(item.key), item.value]));
  const sources = body.blocks.flatMap(block => block.type === 'atomic' ?
    block.entity_ranges.map(range => entities.get(String(range.key))).filter(item => item?.type === 'MARKDOWN') : []);
  if (rendered.length !== sources.length) return 'X 编辑器已加载，表格或代码块的数量与草稿记录不一致。';
  let tables = 0, codes = 0;
  for (const [index, actual] of rendered.entries()) {
    const raw = sources[index]?.data.markdown;
    const expected = typeof raw === 'string' ? markdownPreview(raw) : undefined;
    if (actual.kind === 'embed') {
      if (expected?.kind === 'table') tables++;
      if (expected?.kind === 'code') codes++;
      continue;
    }
    if (actual.kind === 'code') {
      codes++;
      const text = actual.text.replace(/\r\n?/g, '\n');
      if (expected?.kind !== 'code' || (text !== expected.text && text !== expected.text + '\n')) {
        return `X 编辑器中第 ${codes} 个代码块与草稿记录不一致。`;
      }
      continue;
    }
    tables++;
    const prefix = `X 编辑器中第 ${tables} 张表格`;
    if (expected?.kind !== 'table' || expected.rows.length !== actual.rows.length) return prefix + '的行数或类型与草稿记录不一致。';
    for (const [row, cells] of expected.rows.entries()) {
      const shown = actual.rows[row];
      if (!shown || cells.length !== shown.length) return prefix + `第 ${row + 1} 行的列数与草稿记录不一致。`;
      const column = cells.findIndex((cell, i) => {
        const value = shown[i]!;
        if (cell === value) return false;
        // Live Lexical lists keep the marker outside the serialized cell.
        // Only the comparison with the original can prove its actual number.
        if (row && !source && lostMarker(value, cell)) return false;
        if (row && lostMarker(cell, value)) {
          source?.warnings?.add(tableWarning(tables));
          return false;
        }
        return true;
      });
      if (column >= 0) return prefix + `第 ${row + 1} 行第 ${column + 1} 列与草稿记录不一致。`;
    }
  }
}

/** Saved ranges use code points. Restore editor offsets for comparisons and
 * for the original-line excerpts shown when a link or style differs. */
export function savedContent(raw: unknown): unknown {
  const body = object(raw, '草稿正文');
  const blocks = list(body.blocks, '段落').map(item => {
    const block = object(item, '段落');
    const text = string(block.text, '正文文字');
    const units = [0];
    for (const character of text) units.push(units[units.length - 1]! + character.length);
    const convert = (item: unknown) => {
      const range = object(item, '文字范围');
      const [start, end] = bounds(range, text);
      if (units[start] === undefined || units[end] === undefined) throw new Error('草稿文字范围无效。');
      return { ...range, offset: units[start], length: units[end] - units[start] };
    };
    return {
      key: block.key, type: block.type, text, data: {},
      entity_ranges: list(block.entityRanges ?? block.entity_ranges, '实体范围').map(convert),
      inline_style_ranges: list(block.inlineStyleRanges ?? block.inline_style_ranges, '样式范围').map(convert),
    };
  });
  return { blocks, entity_map: body.entityMap ?? body.entity_map };
}

/** Only allow the saved-record path on a proven fresh page without a live
 * editor. A mounted editor, conflicting input or ambiguous page always wins. */
export function verifyDraft(snapshot: DraftSnapshot, id: string, title: string, content: XContent, cover: string | null, previousDocument?: string, review?: ContentCheck): 'editor' | 'record' {
  if (snapshot.id !== id) throw new Error('浏览器已离开本次草稿。');
  const { saved, editorProbe } = snapshot;
  if (snapshot.readIssue) throw new Error(snapshot.readIssue);
  if (!saved) throw new Error('X 尚未返回这篇草稿的保存记录。');
  const fromRecord = snapshot.content === null;
  if (fromRecord) {
    if (!previousDocument || !snapshot.documentId || previousDocument === snapshot.documentId ||
        !saved.contentState || !editorProbe || editorProbe.draftEditors !== 0 || editorProbe.candidates > 1 || editorProbe.hasEditableContent) {
      throw new Error('X 正文编辑器尚未加载，暂时无法核对完整草稿。');
    }
    if (snapshot.titleInputs.some(value => value && value !== title)) throw new Error('刷新后的完整标题不一致。');
  } else if (!snapshot.titleInputs.includes(title)) throw new Error('刷新后的完整标题不一致。');
  if (saved.title !== title) throw new Error('刷新后的完整标题不一致。');
  if (saved.cover !== cover) throw new Error('刷新后的封面不一致。');
  const check = review && { ...review, renderedMarkdown: snapshot.renderedMarkdown };
  verifyContent(content, fromRecord ? savedContent(saved.contentState) : snapshot.content, check);
  if (!fromRecord && saved.contentState) verifyContent(content, savedContent(saved.contentState), review);
  const ids = new Set(contentMediaIds(content));
  if ([...ids].some(id => !saved.media.includes(id))) throw new Error('正文图片没有完整绑定到草稿。');
  if (saved.media.some(id => !ids.has(id) && id !== cover)) throw new Error('草稿中出现了未预期的图片，请检查已保存的草稿。');
  return fromRecord ? 'record' : 'editor';
}
