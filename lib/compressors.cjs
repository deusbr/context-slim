'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { estimateTokens, computeSavings } = require('./tokenizer.cjs');
const { tryRepomixDirectory, tryRtkJsonKeys } = require('./adapters.cjs');

const CODE_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.py', '.go', '.rs', '.java',
  '.kt', '.cs', '.c', '.h', '.cpp', '.hpp', '.rb', '.php', '.swift', '.ps1', '.sh', '.sql', '.yaml', '.yml', '.toml'
]);
const LOG_EXTENSIONS = new Set(['.log', '.out', '.err']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx']);
const CSV_EXTENSIONS = new Set(['.csv', '.tsv']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv', 'target', 'out']);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg', '.pdf', '.zip', '.tar', '.gz', '.7z',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.mp3', '.mp4', '.wav', '.ttf', '.woff', '.woff2', '.db', '.sqlite'
]);

function detectFormat(text, filePath) {
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.json') return 'json';
    if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
    if (LOG_EXTENSIONS.has(ext)) return 'log';
    if (CSV_EXTENSIONS.has(ext)) return 'csv';
    if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown';
    if (CODE_EXTENSIONS.has(ext)) return 'code';
  }

  const trimmed = String(text || '').trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {}
  }

  const lines = trimmed.split(/\r?\n/).slice(0, 20);
  const logHits = lines.filter((l) => /^\d{4}-\d{2}-\d{2}|\[(INFO|WARN|ERROR|DEBUG)\]|\b(ERROR|WARN|Exception|Traceback|at\s+\S+\s*\()/i.test(l)).length;
  if (logHits >= 3) return 'log';

  const codeHits = lines.filter((l) => /^\s*(import |export |const |let |var |function |class |def |async |from |package |using )/.test(l)).length;
  if (codeHits >= 2) return 'code';

  const mdHits = lines.filter((l) => /^\s*(#{1,6}\s|[-*]\s|\|\s.*\s\||```)/.test(l)).length;
  if (mdHits >= 3) return 'markdown';

  return 'text';
}

function summarizeJsonValue(val, level, depth = 0) {
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const maxLen = level === 'aggressive' ? 120 : level === 'balanced' ? 280 : 600;
    if ((/^data:image\/[a-z0-9.+-]+;base64,/i.test(val) || /^[A-Za-z0-9+/]{80,}={0,2}$/.test(val.slice(0, 120))) && val.length > 160) {
      return `<encoded-blob:${val.length} chars>`;
    }
    if (val.length > maxLen) {
      return `${val.slice(0, maxLen)}...<+${val.length - maxLen} chars>`;
    }
    return val;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    const maxItems = level === 'aggressive' ? 2 : level === 'balanced' ? 3 : 8;
    if (val.length <= maxItems) {
      return val.map((item) => summarizeJsonValue(item, level, depth + 1));
    }
    const head = val.slice(0, maxItems).map((item) => summarizeJsonValue(item, level, depth + 1));
    head.push(`<... ${val.length - maxItems} more items omitted (total=${val.length})>`);
    return head;
  }
  if (typeof val === 'object') {
    if (depth > (level === 'aggressive' ? 4 : 7)) {
      return `<object keys=${Object.keys(val).length}>`;
    }
    const out = {};
    const keys = Object.keys(val);
    const maxKeys = level === 'aggressive' ? 25 : level === 'balanced' ? 50 : 120;
    for (const k of keys.slice(0, maxKeys)) {
      Object.defineProperty(out, k, {
        value: summarizeJsonValue(val[k], level, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    if (keys.length > maxKeys) {
      Object.defineProperty(out, '__omittedKeys', {
        value: `${keys.length - maxKeys} more keys`,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    return out;
  }
  return val;
}

function compressJson(text, level, filePath, mode) {
  if (level === 'aggressive' && filePath && mode !== 'standalone') {
    const rtkOut = tryRtkJsonKeys(filePath);
    if (rtkOut) {
      return { content: rtkOut, engine: 'rtk-json' };
    }
  }
  try {
    const parsed = JSON.parse(text);
    const summarized = level === 'light' ? parsed : summarizeJsonValue(parsed, level);
    const compact = JSON.stringify(summarized);
    return { content: compact, engine: 'builtin-json' };
  } catch {
    return compressText(text, level);
  }
}

function compressJsonl(text, level) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  const maxLines = level === 'aggressive' ? 5 : level === 'balanced' ? 12 : 40;
  const sample = lines.slice(0, maxLines).map((l) => {
    try {
      return JSON.stringify(summarizeJsonValue(JSON.parse(l), level));
    } catch {
      return l.trim();
    }
  });
  if (lines.length > maxLines) {
    sample.push(`/* ... ${lines.length - maxLines} more JSONL records omitted (total=${lines.length}) */`);
  }
  return { content: sample.join('\n'), engine: 'builtin-jsonl' };
}

// Only these languages use // and /* */ comments. In Python, shell, YAML, etc. the
// same characters are code (floor division, URLs, globs such as build/*).
const JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);
const SLASH_COMMENT_EXTENSIONS = new Set([
  ...JS_EXTENSIONS, '.go', '.rs', '.java', '.kt', '.cs', '.c', '.h', '.cpp', '.hpp', '.swift', '.php'
]);
const INDENT_SENSITIVE_EXTENSIONS = new Set(['.py', '.yaml', '.yml']);
const REGEX_PUNCTUATOR = /(?:^|[(,=:[!&|?{};+\-*%~^>])$/;
// A keyword used as a name (stats.new, stats.\nnew, this.#in, $of) or non-ASCII suffix (maçãin) is a value; a spread (...await) is not a member access.
const REGEX_KEYWORD = /(?<![\p{ID_Continue}$#])(?<!(?:^|[^.])\.\s*)(?:return|typeof|case|delete|void|throw|new|in|of|yield|await|else|do|instanceof)$/u;
// Longer candidates are treated as division, which keeps repeated unterminated "/[" linear.
const MAX_REGEX_LENGTH = 4096;
// A Rust apostrophe opens a literal only when it closes after one character; otherwise it is a lifetime.
const RUST_CHAR_LITERAL = /'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|[^\n])|[^'\\\n])'/uy;

// "before" holds the last significant characters, with one space wherever whitespace or a comment separated them.
function regexAllowedAfter(before) {
  // "i++ /" and "i-- /" are divisions.
  if (before.endsWith('++') || before.endsWith('--')) return false;
  if (before.endsWith('!')) {
    // TypeScript non-null assertion ("total! /", "total ! /", "'x'! /") versus logical not ("return !/x/").
    const operand = before.replace(/\s*!+$/, '');
    if (/[\p{ID_Continue}$)\]'"`]$/u.test(operand)) return REGEX_KEYWORD.test(operand);
  }
  return REGEX_PUNCTUATOR.test(before) || REGEX_KEYWORD.test(before);
}

// 'js' | 'rust' | 'slash' | 'php' | 'none' (no stripping) | 'unknown' (whole-line comments only)
function commentSyntax(ext) {
  if (JS_EXTENSIONS.has(ext)) return 'js';
  if (ext === '.php') return 'php';
  if (ext === '.rs') return 'rust';
  if (SLASH_COMMENT_EXTENSIONS.has(ext)) return 'slash';
  return CODE_EXTENSIONS.has(ext) ? 'none' : 'unknown';
}

// Returns the index just past a JS regex literal starting at `start`, or -1.
function regexLiteralEnd(source, start) {
  let inClass = false;
  const limit = Math.min(source.length, start + MAX_REGEX_LENGTH);
  for (let i = start + 1; i < limit; i += 1) {
    const ch = source[i];
    if (ch === '\n') return -1;
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
  }
  return -1;
}

function startsLine(source, index) {
  let i = index - 1;
  while (i >= 0 && (source[i] === ' ' || source[i] === '\t')) i -= 1;
  return i < 0 || source[i] === '\n';
}

function stripCommentsFromCode(source, level, syntax) {
  // Preserve string/regex literals while stripping /* */ and // comments.
  // When in doubt, keep the text: a surviving comment costs tokens, deleted code corrupts context.
  if (syntax === 'none') return source;
  let out = '';
  let before = ''; // recent significant code, used to tell a regex literal from a division
  let gap = false;
  let i = 0;
  const n = source.length;
  let quote = null;
  const templates = []; // brace depth of each open JS template ${ ... } expression

  const emit = (chunk) => {
    out += chunk;
    const solid = chunk.trim();
    if (!solid) {
      gap = true;
      return;
    }
    before = (before + (gap && before ? ' ' : '') + solid).slice(-32);
    gap = false;
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      if (ch === '\\' && i + 1 < n && !(quote === '`' && syntax !== 'js')) {
        const length = next === '\r' && source[i + 2] === '\n' ? 3 : 2;
        emit(source.slice(i, i + length));
        i += length;
        continue;
      }
      if (syntax === 'js' && quote === '`' && ch === '$' && next === '{') {
        emit('${');
        templates.push(0);
        quote = null;
        i += 2;
        continue;
      }
      emit(ch);
      if (ch === quote) quote = null;
      // JS strings and C-family char literals cannot span lines. Closing them here stops a
      // stray apostrophe (JSX text, Rust lifetimes) from leaking. PHP strings may span lines.
      else if (ch === '\n' && ((syntax === 'js' && quote !== '`') || (syntax === 'slash' && quote === '\''))) quote = null;
      i += 1;
      continue;
    }

    if (ch === '\'' && syntax === 'rust') {
      RUST_CHAR_LITERAL.lastIndex = i;
      const literal = RUST_CHAR_LITERAL.exec(source);
      const chunk = literal ? literal[0] : ch;
      emit(chunk);
      i += chunk.length;
      continue;
    }

    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      emit(ch);
      i += 1;
      continue;
    }

    if (templates.length && (ch === '{' || ch === '}')) {
      const top = templates.length - 1;
      if (ch === '{') templates[top] += 1;
      else if (templates[top] > 0) templates[top] -= 1;
      else {
        templates.pop();
        quote = '`';
      }
      emit(ch);
      i += 1;
      continue;
    }

    // Outside strings, a backslash escapes the next character (e.g. \/ inside a regex).
    if (ch === '\\' && next !== undefined && next !== '\n') {
      emit(ch + next);
      i += 2;
      continue;
    }

    const mayBeComment = ch === '/' && (syntax !== 'unknown' || startsLine(source, i));

    if (ch === '/' && next === '*' && mayBeComment) {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) {
        emit(source.slice(i));
        break;
      }
      if (level === 'light' && source[i + 2] === '*') out += source.slice(i, end + 2);
      else if (!gap && /\w$/.test(before) && /\w/.test(source[end + 2] || '')) out += ' ';
      gap = true;
      i = end + 2;
      continue;
    }

    // "://" is a URL (JSX text, unquoted values), not a comment.
    if (ch === '/' && next === '/' && mayBeComment && source[i - 1] !== ':') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }

    // After "}", "/>" closes a JSX tag and "/ " or "/{" is JSX text/expression or a division.
    const closesBrace = before.endsWith('}') && (next === '>' || next === ' ' || next === '{');
    if (ch === '/' && next !== '/' && next !== '*' && syntax === 'js' && !closesBrace && regexAllowedAfter(before)) {
      const end = regexLiteralEnd(source, i);
      if (end !== -1) {
        emit(source.slice(i, end));
        i = end;
        continue;
      }
    }

    emit(ch);
    i += 1;
  }

  return out;
}

function extractCodeSkeleton(source) {
  const lines = source.split(/\r?\n/);
  const kept = [];
  const sigRegex = /^\s*(export\s+|async\s+|public\s+|private\s+|protected\s+|static\s+|function\s+|class\s+|interface\s+|type\s+|enum\s+|def\s+|fn\s+|func\s+|const\s+\w+\s*=\s*(async\s+)?\(|module\.exports)/;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^\s*(import\s+|from\s+\S+\s+import|const\s+\{?[\w,\s]+\}?\s*=\s*require\()/.test(line)) {
      kept.push(trimmed);
      continue;
    }
    if (sigRegex.test(line)) {
      kept.push(trimmed.endsWith('{') ? `${trimmed} ... }` : trimmed);
    }
  }
  return kept.length >= 3 ? kept.join('\n') : lines.map((l) => l.trimEnd()).filter(Boolean).join('\n');
}

function compressCode(text, level, filePath) {
  const ext = filePath ? path.extname(filePath).toLowerCase() : '';
  const syntax = commentSyntax(ext);
  const keepIndent = syntax === 'unknown' || INDENT_SENSITIVE_EXTENSIONS.has(ext);
  const cleaned = stripCommentsFromCode(String(text || ''), level, syntax);
  const lines = cleaned
    .split(/\r?\n/)
    // The lookbehind stops the engine from retrying inside a long run of spaces (quadratic).
    .map((l) => l.replace(/(?<![ \t])[ \t]+$/, ''));

  // Collapse consecutive blank lines
  const collapsed = [];
  let blankRun = 0;
  for (const line of lines) {
    if (!line.trim()) {
      blankRun += 1;
      if (blankRun <= (level === 'light' ? 1 : 0)) {
        collapsed.push('');
      }
    } else {
      blankRun = 0;
      collapsed.push(level === 'aggressive' && !keepIndent ? line.replace(/^\s+/, (m) => (m.length > 2 ? '  ' : m)) : line);
    }
  }

  const compact = collapsed.join('\n');
  const nonEmptyLines = collapsed.filter((l) => l.trim().length > 0).length;
  if (level === 'aggressive' && nonEmptyLines > 40) {
    return { content: extractCodeSkeleton(compact), engine: 'builtin-code-skeleton' };
  }
  return { content: compact, engine: 'builtin-code' };
}

function compressLog(text, level) {
  // Strip ANSI escape sequences
  const noAnsi = String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const lines = noAnsi.split(/\r?\n/);

  const normalizeForDedup = (line) =>
    line
      .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
      .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
      .trim();

  const deduped = [];
  let prevNorm = null;
  let prevRaw = '';
  let repeatCount = 0;

  for (const raw of lines) {
    const trimmed = raw.trimEnd();
    if (!trimmed.trim()) continue;
    const norm = normalizeForDedup(trimmed);
    if (norm === prevNorm) {
      repeatCount += 1;
    } else {
      if (repeatCount > 0) {
        deduped.push(`${prevRaw} [repeated ${repeatCount + 1}x]`);
        repeatCount = 0;
      } else if (prevNorm !== null) {
        deduped.push(prevRaw);
      }
      prevNorm = norm;
      prevRaw = trimmed;
    }
  }
  if (prevNorm !== null) {
    deduped.push(repeatCount > 0 ? `${prevRaw} [repeated ${repeatCount + 1}x]` : prevRaw);
  }

  if (level === 'light' || deduped.length <= 60) {
    return { content: deduped.join('\n'), engine: 'builtin-log' };
  }

  // Keep errors/warnings + context + head/tail
  const keepIdx = new Set();
  const headCount = level === 'aggressive' ? 5 : 10;
  const tailCount = level === 'aggressive' ? 10 : 20;
  for (let i = 0; i < Math.min(headCount, deduped.length); i += 1) keepIdx.add(i);
  for (let i = Math.max(0, deduped.length - tailCount); i < deduped.length; i += 1) keepIdx.add(i);

  const radius = level === 'aggressive' ? 1 : 2;
  for (let i = 0; i < deduped.length; i += 1) {
    if (/\b(error|err|fatal|exception|traceback|fail|failed|warn|warning|panic)\b/i.test(deduped[i])) {
      for (let j = Math.max(0, i - radius); j <= Math.min(deduped.length - 1, i + radius); j += 1) {
        keepIdx.add(j);
      }
    }
  }

  const out = [];
  let skipping = 0;
  for (let i = 0; i < deduped.length; i += 1) {
    if (keepIdx.has(i)) {
      if (skipping > 0) {
        out.push(`... [${skipping} non-error log lines omitted] ...`);
        skipping = 0;
      }
      out.push(deduped[i]);
    } else {
      skipping += 1;
    }
  }
  if (skipping > 0) {
    out.push(`... [${skipping} non-error log lines omitted] ...`);
  }

  return { content: out.join('\n'), engine: 'builtin-log-errors' };
}

function compressCsv(text, level) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length <= 15) return { content: lines.join('\n'), engine: 'builtin-csv' };
  const head = level === 'aggressive' ? 5 : level === 'balanced' ? 10 : 25;
  const tail = level === 'aggressive' ? 2 : 5;
  if (lines.length <= head + tail + 1) return { content: lines.join('\n'), engine: 'builtin-csv' };

  const out = [
    ...lines.slice(0, head),
    `# ... ${lines.length - head - tail} rows omitted (total=${lines.length - 1} data rows) ...`,
    ...lines.slice(lines.length - tail)
  ];
  return { content: out.join('\n'), engine: 'builtin-csv' };
}

function compressMarkdown(text, level) {
  let out = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  const lines = out.split(/\r?\n/).map((l) => l.replace(/[ \t]+$/g, ''));
  const kept = [];
  let blankRun = 0;
  for (const line of lines) {
    if (level === 'aggressive' && /^([-*_])\1{2,}$/.test(line.trim())) continue;
    if (!line.trim()) {
      blankRun += 1;
      if (blankRun <= 1) kept.push('');
    } else {
      blankRun = 0;
      kept.push(line);
    }
  }
  return { content: kept.join('\n').trim(), engine: 'builtin-markdown' };
}

function compressText(text, level) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/[ \t]+$/g, '').replace(/[ \t]{2,}/g, ' '));
  const kept = [];
  const seenLong = new Set();
  let blankRun = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      blankRun += 1;
      if (blankRun <= (level === 'aggressive' ? 0 : 1)) kept.push('');
      continue;
    }
    blankRun = 0;
    if (level !== 'light' && trimmed.length > 40) {
      if (seenLong.has(trimmed)) continue;
      seenLong.add(trimmed);
    }
    kept.push(line);
  }
  return { content: kept.join('\n').trim(), engine: 'builtin-text' };
}

function splitsSurrogatePair(text, index) {
  return text.codePointAt(index - 1) > 0xFFFF;
}

function enforceMaxTokens(content, maxTokens) {
  if (!(maxTokens > 0) || estimateTokens(content) <= maxTokens) return content;
  if (maxTokens < 1) return '';

  let best = '…';
  let low = 1;
  // The length component of estimateTokens rules out any longer payload.
  let high = Math.min(content.length - 1, Math.floor(maxTokens * 8));
  while (low <= high) {
    const chars = Math.floor((low + high) / 2);
    let headEnd = Math.ceil(chars * 0.75);
    let tailStart = content.length - (chars - headEnd);
    if (splitsSurrogatePair(content, headEnd)) headEnd -= 1;
    if (splitsSurrogatePair(content, tailStart)) tailStart += 1;

    if (headEnd === 0 && tailStart === content.length) {
      low = chars + 1;
      continue;
    }
    const candidate = content.slice(0, headEnd) + '\n…\n' + content.slice(tailStart);
    if (estimateTokens(candidate) <= maxTokens) {
      best = candidate;
      low = chars + 1;
    } else {
      high = chars - 1;
    }
  }
  return best;
}

function compressContent(input, options = {}) {
  const level = ['light', 'balanced', 'aggressive'].includes(options.level) ? options.level : 'balanced';
  const mode = ['auto', 'hybrid', 'standalone'].includes(options.mode) ? options.mode : 'auto';
  const format = options.format && options.format !== 'auto'
    ? options.format
    : detectFormat(input, options.filePath);

  let result;
  if (format === 'json') result = compressJson(input, level, options.filePath, mode);
  else if (format === 'jsonl') result = compressJsonl(input, level);
  else if (format === 'code') result = compressCode(input, level, options.filePath);
  else if (format === 'log') result = compressLog(input, level);
  else if (format === 'csv') result = compressCsv(input, level);
  else if (format === 'markdown') result = compressMarkdown(input, level);
  else result = compressText(input, level);

  const finalContent = enforceMaxTokens(result.content, options.maxTokens);
  const stats = computeSavings(input, finalContent);

  return {
    format,
    level,
    engine: result.engine,
    content: finalContent,
    stats
  };
}

function collectFilesRecursive(rootDir, maxFiles = 200) {
  const results = [];
  function walk(dir) {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size > 1024 * 1024) continue;
          results.push(fullPath);
        } catch {}
      }
    }
  }
  walk(rootDir);
  return results;
}

function compressDirectory(dirPath, options = {}) {
  const level = ['light', 'balanced', 'aggressive'].includes(options.level) ? options.level : 'balanced';
  const mode = ['auto', 'hybrid', 'standalone'].includes(options.mode) ? options.mode : 'auto';
  const files = collectFilesRecursive(dirPath, options.maxFiles || 120);

  let rawTotal = '';
  for (const file of files) {
    try {
      rawTotal += `\n// ${path.relative(dirPath, file)}\n${fs.readFileSync(file, 'utf8')}`;
    } catch {}
  }

  if (mode !== 'standalone') {
    const repomixOut = tryRepomixDirectory(dirPath);
    if (repomixOut) {
      const trimmed = enforceMaxTokens(repomixOut, options.maxTokens);
      return {
        target: dirPath,
        type: 'directory',
        fileCount: files.length,
        engine: 'repomix-ast',
        level,
        content: trimmed,
        stats: computeSavings(rawTotal, trimmed)
      };
    }
  }

  const chunks = [`# Context Pack: ${path.basename(dirPath)} (${files.length} files, level=${level})`];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const rel = path.relative(dirPath, file).replace(/\\/g, '/');
      const res = compressContent(raw, { level, mode: 'standalone', filePath: file });
      chunks.push(`\n## ${rel} [${res.format}; ${res.stats.beforeTokens}->${res.stats.afterTokens} tok]\n${res.content}`);
    } catch {}
  }

  const packed = enforceMaxTokens(chunks.join('\n'), options.maxTokens);
  return {
    target: dirPath,
    type: 'directory',
    fileCount: files.length,
    engine: 'builtin-directory',
    level,
    content: packed,
    stats: computeSavings(rawTotal, packed)
  };
}

function compressPath(targetPath, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('A file or directory path is required.');
  }
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    return compressDirectory(resolved, options);
  }
  if (!stat.isFile()) {
    throw new Error(`Unsupported path type (expected file or directory): ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const res = compressContent(raw, { ...options, filePath: resolved });
  return {
    target: resolved,
    type: 'file',
    fileCount: 1,
    ...res
  };
}

function auditPath(targetPath, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('A file or directory path is required.');
  }
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const raw = fs.readFileSync(resolved, 'utf8');
    const res = compressContent(raw, { ...options, filePath: resolved, mode: 'standalone' });
    return {
      target: resolved,
      type: 'file',
      format: res.format,
      fileCount: 1,
      stats: res.stats
    };
  }
  if (!stat.isDirectory()) {
    throw new Error(`Unsupported path type (expected file or directory): ${resolved}`);
  }

  const files = collectFilesRecursive(resolved, options.maxFiles || 120);
  let beforeTokens = 0;
  let afterTokens = 0;
  const breakdown = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const res = compressContent(raw, { ...options, filePath: file, mode: 'standalone' });
      beforeTokens += res.stats.beforeTokens;
      afterTokens += res.stats.afterTokens;
      breakdown.push({
        file: path.relative(resolved, file).replace(/\\/g, '/'),
        format: res.format,
        beforeTokens: res.stats.beforeTokens,
        afterTokens: res.stats.afterTokens,
        savedPercent: res.stats.savedPercent
      });
    } catch {}
  }
  breakdown.sort((a, b) => b.beforeTokens - a.beforeTokens);
  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  return {
    target: resolved,
    type: 'directory',
    fileCount: files.length,
    stats: {
      beforeTokens,
      afterTokens,
      savedTokens,
      savedPercent: beforeTokens > 0 ? Number(((savedTokens / beforeTokens) * 100).toFixed(1)) : 0
    },
    topFiles: breakdown.slice(0, 10)
  };
}

module.exports = {
  detectFormat,
  compressContent,
  compressDirectory,
  compressPath,
  auditPath
};
