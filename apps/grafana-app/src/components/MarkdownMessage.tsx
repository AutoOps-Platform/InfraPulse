import React from 'react';
import { css } from '@emotion/css';
import type { GrafanaTheme2 } from '@grafana/data';
import { useStyles2 } from '@grafana/ui';

const getMarkdownStyles = (t: GrafanaTheme2) => ({
  root: css`
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(1)};
    color: ${t.colors.text.primary};
    line-height: 1.6;
    word-break: break-word;
  `,
  paragraph: css`
    margin: 0;
  `,
  heading: css`
    margin: ${t.spacing(0.5, 0, 0)};
    font-weight: ${t.typography.fontWeightBold};
    color: ${t.colors.text.primary};
    line-height: 1.35;
  `,
  h1: css`
    font-size: 16px;
  `,
  h2: css`
    font-size: 15px;
  `,
  h3: css`
    font-size: 14px;
  `,
  list: css`
    margin: 0;
    padding-left: ${t.spacing(2.5)};
    display: flex;
    flex-direction: column;
    gap: ${t.spacing(0.5)};
    li {
      margin: 0;
    }
  `,
  blockquote: css`
    margin: 0;
    padding: ${t.spacing(0.75, 1.25)};
    border-left: 3px solid ${t.colors.primary.border};
    background: ${t.colors.background.primary};
    color: ${t.colors.text.secondary};
    border-radius: 0 ${t.shape.radius.default} ${t.shape.radius.default} 0;
  `,
  hr: css`
    border: 0;
    border-top: 1px solid ${t.colors.border.weak};
    margin: ${t.spacing(0.5, 0)};
  `,
  inlineCode: css`
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 0.9em;
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    padding: 1px 5px;
    color: ${t.colors.text.primary};
  `,
  codeBlockWrap: css`
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    overflow: hidden;
  `,
  codeLang: css`
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: ${t.colors.text.secondary};
    padding: ${t.spacing(0.5, 1.25)};
    border-bottom: 1px solid ${t.colors.border.weak};
    background: ${t.colors.background.canvas};
  `,
  codePre: css`
    margin: 0;
    padding: ${t.spacing(1, 1.25)};
    font-family: ${t.typography.fontFamilyMonospace};
    font-size: 12px;
    line-height: 1.5;
    overflow-x: auto;
    white-space: pre;
    color: ${t.colors.text.primary};
  `,
  link: css`
    color: ${t.colors.text.link};
    text-decoration: underline;
    &:hover {
      opacity: 0.85;
    }
  `,
  tableWrap: css`
    overflow-x: auto;
  `,
  table: css`
    width: 100%;
    border-collapse: collapse;
    font-size: ${t.typography.sm.fontSize};
    background: ${t.colors.background.primary};
    border: 1px solid ${t.colors.border.weak};
    border-radius: ${t.shape.radius.default};
    overflow: hidden;
    th,
    td {
      padding: ${t.spacing(0.75, 1.25)};
      border-bottom: 1px solid ${t.colors.border.weak};
      text-align: left;
    }
    th {
      color: ${t.colors.text.secondary};
      font-weight: ${t.typography.fontWeightMedium};
      background: ${t.colors.background.canvas};
    }
    tbody tr:last-child td {
      border-bottom: none;
    }
  `,
});

const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const UL_ITEM_RE = /^\s*[-*•]\s+(.+)$/;
const OL_ITEM_RE = /^\s*\d+[.)]\s+(.+)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function findSingleItalicClose(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    if (text[pos] === '`') {
      const codeEnd = text.indexOf('`', pos + 1);
      if (codeEnd !== -1) {
        pos = codeEnd + 1;
        continue;
      }
    }
    if (text.startsWith('**', pos)) {
      const boldEnd = text.indexOf('**', pos + 2);
      if (boldEnd !== -1) {
        pos = boldEnd + 2;
        continue;
      }
    }
    if (text[pos] === '*' && text[pos + 1] !== '*' && !/\s/.test(text[pos - 1] ?? '')) {
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function renderInline(
  text: string,
  styles: ReturnType<typeof getMarkdownStyles>,
  keyPrefix: string,
  depth = 0,
): React.ReactNode[] {
  if (depth > 4 || !text) {
    return [text];
  }

  const nodes: React.ReactNode[] = [];
  let buffer = '';
  let i = 0;
  let tokenIdx = 0;

  const flushBuffer = () => {
    if (buffer) {
      nodes.push(buffer);
      buffer = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Inline code: `...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flushBuffer();
        nodes.push(
          <code key={`${keyPrefix}-c-${tokenIdx++}`} className={styles.inlineCode}>
            {text.slice(i + 1, end)}
          </code>,
        );
        i = end + 1;
        continue;
      }
    }

    // Markdown link: [label](https://...)
    if (ch === '[') {
      const labelEnd = text.indexOf(']', i + 1);
      if (labelEnd > i + 1 && text[labelEnd + 1] === '(') {
        const urlEnd = text.indexOf(')', labelEnd + 2);
        if (urlEnd > labelEnd + 2) {
          const label = text.slice(i + 1, labelEnd);
          const url = text.slice(labelEnd + 2, urlEnd).trim();
          if (isSafeHttpUrl(url)) {
            flushBuffer();
            const k = `${keyPrefix}-a-${tokenIdx++}`;
            nodes.push(
              <a key={k} href={url} target="_blank" rel="noopener noreferrer" className={styles.link}>
                {renderInline(label, styles, k, depth + 1)}
              </a>,
            );
            i = urlEnd + 1;
            continue;
          }
        }
      }
    }

    // Bold: **...**
    if (text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flushBuffer();
        const k = `${keyPrefix}-b-${tokenIdx++}`;
        nodes.push(<strong key={k}>{renderInline(text.slice(i + 2, end), styles, k, depth + 1)}</strong>);
        i = end + 2;
        continue;
      }
    }

    // Strikethrough: ~~...~~
    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        flushBuffer();
        const k = `${keyPrefix}-s-${tokenIdx++}`;
        nodes.push(<del key={k}>{renderInline(text.slice(i + 2, end), styles, k, depth + 1)}</del>);
        i = end + 2;
        continue;
      }
    }

    // Italic: *...*
    if (ch === '*' && text[i + 1] !== '*' && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const end = findSingleItalicClose(text, i + 1);
      if (end > i + 1) {
        flushBuffer();
        const k = `${keyPrefix}-i-${tokenIdx++}`;
        nodes.push(<em key={k}>{renderInline(text.slice(i + 1, end), styles, k, depth + 1)}</em>);
        i = end + 1;
        continue;
      }
    }

    // Underscore italic: _..._ (strict word boundaries so snake_case metric names stay intact)
    if (
      ch === '_' &&
      (i === 0 || !WORD_CHAR_RE.test(text[i - 1])) &&
      i + 1 < text.length &&
      !/[\s_]/.test(text[i + 1])
    ) {
      let end = text.indexOf('_', i + 1);
      while (end !== -1) {
        const prevOk = !/[\s_]/.test(text[end - 1]);
        const nextOk = end + 1 === text.length || !WORD_CHAR_RE.test(text[end + 1]);
        if (prevOk && nextOk) {
          break;
        }
        end = text.indexOf('_', end + 1);
      }
      if (end > i + 1) {
        flushBuffer();
        const k = `${keyPrefix}-u-${tokenIdx++}`;
        nodes.push(<em key={k}>{renderInline(text.slice(i + 1, end), styles, k, depth + 1)}</em>);
        i = end + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flushBuffer();
  return nodes;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? '';
  const trimmed = line.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.startsWith('```')) {
    return true;
  }
  if (HEADING_RE.test(trimmed)) {
    return true;
  }
  if (HR_RE.test(trimmed)) {
    return true;
  }
  if (trimmed.startsWith('>')) {
    return true;
  }
  if (UL_ITEM_RE.test(line)) {
    return true;
  }
  if (OL_ITEM_RE.test(line)) {
    return true;
  }
  if (line.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1])) {
    return true;
  }
  return false;
}

export interface MarkdownMessageProps {
  content: string;
}

export function MarkdownMessage({ content }: MarkdownMessageProps) {
  const ui = useStyles2(getMarkdownStyles);
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      blocks.push(
        <div key={`b-${blockIdx++}`} className={ui.codeBlockWrap}>
          {lang && <div className={ui.codeLang}>{lang}</div>}
          <pre className={ui.codePre}>
            <code>{codeLines.join('\n')}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push(<hr key={`b-${blockIdx++}`} className={ui.hr} />);
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const key = `b-${blockIdx++}`;
      const sizeClass = level === 1 ? ui.h1 : level === 2 ? ui.h2 : ui.h3;
      blocks.push(
        <div key={key} role="heading" aria-level={Math.min(level + 2, 6)} className={`${ui.heading} ${sizeClass}`}>
          {renderInline(text, ui, key)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <div key={key} className={ui.tableWrap}>
          <table className={ui.table}>
            <thead>
              <tr>
                {headers.map((cell, cIdx) => (
                  <th key={`${key}-h-${cIdx}`} scope="col">
                    {renderInline(cell, ui, `${key}-h-${cIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={`${key}-r-${rIdx}`}>
                  {headers.map((_, cIdx) => (
                    <td key={`${key}-r-${rIdx}-c-${cIdx}`}>
                      {renderInline(row[cIdx] ?? '', ui, `${key}-r-${rIdx}-c-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <blockquote key={key} className={ui.blockquote}>
          {quoteLines.map((ql, qIdx) => (
            <React.Fragment key={`${key}-q-${qIdx}`}>
              {qIdx > 0 && <br />}
              {renderInline(ql, ui, `${key}-q-${qIdx}`)}
            </React.Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (UL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = UL_ITEM_RE.exec(lines[i]);
        if (!m) {
          break;
        }
        items.push(m[1]);
        i += 1;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <ul key={key} className={ui.list}>
          {items.map((item, itemIdx) => (
            <li key={`${key}-li-${itemIdx}`}>{renderInline(item, ui, `${key}-li-${itemIdx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (OL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = OL_ITEM_RE.exec(lines[i]);
        if (!m) {
          break;
        }
        items.push(m[1]);
        i += 1;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <ol key={key} className={ui.list}>
          {items.map((item, itemIdx) => (
            <li key={`${key}-ol-${itemIdx}`}>{renderInline(item, ui, `${key}-ol-${itemIdx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const key = `b-${blockIdx++}`;
    blocks.push(
      <p key={key} className={ui.paragraph}>
        {paraLines.map((pl, pIdx) => (
          <React.Fragment key={`${key}-p-${pIdx}`}>
            {pIdx > 0 && <br />}
            {renderInline(pl, ui, `${key}-p-${pIdx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className={ui.root}>{blocks}</div>;
}
