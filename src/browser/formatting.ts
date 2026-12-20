type Span = [start: number, end: number];
export type EntitySignature = [start: number, end: number, kind: string, payload: unknown];

/** The excerpt is for the local dialog only. Never log the article or link targets. */
export class FormattingMismatchError extends Error {
  readonly heading: string;
  constructor(
    readonly blockIndex: number,
    readonly reason: string,
    readonly details: string[],
    readonly sourceLine?: number,
    readonly draftUrl?: string,
  ) {
    const location = sourceLine ? `原文第 ${sourceLine} 行起` : `正文第 ${blockIndex + 1} 段`;
    const heading = `${location}，${reason}`;
    super([heading, ...details, ...(draftUrl ? [draftUrl] : [])].join('\n'));
    this.heading = heading;
    this.name = 'FormattingMismatchError';
  }
}

function excerpt(text: string, position: number): string {
  const before = Array.from(text.slice(0, position)), after = Array.from(text.slice(position));
  return (before.length > 16 ? '…' : '') + before.slice(-16).join('') + after.slice(0, 40).join('') + (after.length > 40 ? '…' : '');
}

function marked(text: string, span: Span | undefined, position: number): string {
  if (!span) return '此处没有';
  const [start, end] = span;
  return `「${excerpt(text.slice(start, end), Math.max(0, position - start))}」`;
}

function difference(index: number, text: string, position: number, reason: string, rows: string[]): FormattingMismatchError {
  const details = [`原文附近 ${excerpt(text, position)}`, ...rows].map(row => row.replace(/\n/g, '↵'));
  if (details.some(row => row.includes('↵'))) details.push('↵ 表示换行。');
  return new FormattingMismatchError(index, reason, details);
}

function styleSpan(styles: string[], name: string, position: number): Span | undefined {
  const has = (index: number) => styles[index]?.split(',').includes(name);
  let start = position;
  // At a shifted boundary the other run can start later or end just here.
  if (!has(start) && !has(start - 1)) {
    while (start < styles.length && !has(start)) start++;
    if (start === styles.length) return undefined;
  }
  while (has(start - 1)) start--;
  let end = start;
  while (has(end)) end++;
  return [start, end];
}

export function styleMismatch(index: number, text: string, before: string[], after: string[], position: number): FormattingMismatchError {
  const left = before[position]?.split(',').filter(Boolean) ?? [];
  const right = after[position]?.split(',').filter(Boolean) ?? [];
  const name = left.find(value => !right.includes(value)) ?? right.find(value => !left.includes(value)) ?? '';
  const labels: Record<string, string> = { BOLD: '加粗', ITALIC: '斜体', STRIKETHROUGH: '删除线' };
  const label = labels[name] ?? '文字样式';
  let expected = styleSpan(before, name, position), actual = styleSpan(after, name, position);
  if (actual && expected && actual[0] > expected[1]) actual = undefined;
  if (actual && expected && expected[0] > actual[1]) expected = undefined;
  return difference(index, text, position, `${label}范围与 X 草稿不一致。`, [
    `原文${label} ${marked(text, expected, position)}`,
    `草稿${label} ${marked(text, actual, position)}`,
  ]);
}

export function linkMismatch(index: number, text: string, before?: EntitySignature, after?: EntitySignature): FormattingMismatchError {
  const position = Math.min(before?.[0] ?? text.length, after?.[0] ?? text.length);
  if (before && after && before[0] === after[0] && before[1] === after[1]) {
    return difference(index, text, position, '链接地址与 X 草稿不一致。', [`请检查链接 ${marked(text, [before[0], before[1]], position)}`]);
  }
  const left = before && (!after || before[0] <= after[1]) ? [before[0], before[1]] as Span : undefined;
  const right = after && (!before || after[0] <= before[1]) ? [after[0], after[1]] as Span : undefined;
  return difference(index, text, position, '链接范围与 X 草稿不一致。', [
    `原文链接 ${marked(text, left, position)}`,
    `草稿链接 ${marked(text, right, position)}`,
  ]);
}
