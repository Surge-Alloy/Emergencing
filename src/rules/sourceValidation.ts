import { javascriptLanguage } from '@codemirror/lang-javascript';
import type { RuleLanguage } from '../engine/types';

type Validation = { ok: true } | { ok: false; line: number; reason: 'non-ascii-code' | 'invalid-comment' };
type Span = { from: number; to: number };
const newline = /\r\n?|\n/;
const forbidden = /[\u00B7\u2022\u2219\u30FB\u2027\u3002]/g;
const invalidComment = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u00B7\u2022\u2219\u30FB\u2027\u3002]/;

// Lezer expects LF line endings. Keep offsets stable for the compiler's source edits
export function parseJsSource(source: string) {
  return javascriptLanguage.parser.parse(source.replace(/\r(?!\n)|[\u2028\u2029]/g, '\n'));
}
type JsTree = ReturnType<typeof parseJsSource>;

function commentSpans(source: string, language: RuleLanguage, tree?: JsTree): Span[] {
  const spans: Span[] = [];
  if (language === 'js') {
    // Use the same grammar for regex literals, escaped quotes and template interpolations
    (tree ?? parseJsSource(source)).iterate({ enter({ name, from, to }) {
      // Lezer includes CR in a line comment ending at CRLF, keep that pair together
      if (name === 'LineComment' && source[to - 1] === '\r') to--;
      if (name === 'LineComment' || name === 'BlockComment') spans.push({ from, to });
    } });
  } else {
    const tokens = /"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|(?:#|\/\/)[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
    for (const { 0: text, index } of source.matchAll(tokens)) {
      if (/^[#/]/.test(text)) spans.push({ from: index, to: index + text.length });
    }
  }
  return spans;
}

export function validateRuleSource(source: string, language: RuleLanguage, tree?: JsTree): Validation {
  const spans = commentSpans(source, language, tree);
  let span = 0, line = 1;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\n' || (c === '\r' && source[i + 1] !== '\n')) line++;
    while (span < spans.length && i >= spans[span].to) span++;
    if (span < spans.length && i >= spans[span].from) {
      if (invalidComment.test(c)) return { ok: false, line, reason: 'invalid-comment' };
    } else if (source.charCodeAt(i) > 127) return { ok: false, line, reason: 'non-ascii-code' };
  }
  return { ok: true };
}

export function stripRuleComments(source: string, language: RuleLanguage): string {
  let cursor = 0, result = '';
  for (const { from, to } of commentSpans(source, language)) {
    result += source.slice(cursor, from) + source.slice(from, to).replace(/[^\r\n]/g, ' ');
    cursor = to;
  }
  return result + source.slice(cursor);
}

export function sanitizeParamComment(raw: string): string | undefined {
  return raw.trim().replace(/^(?:#|\/\/|\/\*)|\*\/$/g, '').replace(forbidden, '/')
    .replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[.\s]+$/, '') || undefined;
}

export function extractLineComments(source: string, language: RuleLanguage, tree?: JsTree) {
  const inlineComments = new Map<number, string>();
  const standaloneComments = new Map<number, string>();
  let cursor = 0, line = 1;
  for (const { from, to } of commentSpans(source, language, tree)) {
    const before = source.slice(cursor, from).split(newline);
    line += before.length - 1;
    const raw = source.slice(from, to);
    const end = line + raw.split(newline).length - 1;
    const comment = sanitizeParamComment(raw);
    if (comment) {
      const inline = !!before.at(-1)?.trim() || /^[ \t]*[^\s]/.test(source.slice(to));
      if (inline) inlineComments.set(line, comment);
      else standaloneComments.set(end, comment);
    }
    cursor = to;
    line = end;
  }
  const findParamComment = (startLine: number, endLine = startLine) =>
    inlineComments.get(endLine) ?? inlineComments.get(startLine) ?? standaloneComments.get(startLine - 1);
  return { inlineComments, standaloneComments, findParamComment };
}
