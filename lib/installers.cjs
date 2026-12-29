'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { parse: parseToml } = require('./vendor/smol-toml.cjs');

const SKILL_SOURCE = path.resolve(__dirname, '../skill/SKILL.md');
const MCP_SERVER_PATH = path.resolve(__dirname, '../bin/mcp-server.cjs');
const CLI_PATH = path.resolve(__dirname, '../bin/context-slim.cjs');

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function setOwnProperty(target, key, value) {
  if (UNSAFE_KEYS.has(key)) {
    throw new Error(`Unsafe property key: ${key}`);
  }
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true
  });
}

function getClientTargets(opts = {}) {
  const home = opts.home || os.homedir();
  const appdata = opts.appdata || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const platform = opts.platform || process.platform;
  const roamingDir = platform === 'win32'
    ? appdata
    : platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : path.join(home, '.config');

  const claudeDesktopConfig = path.join(roamingDir, 'Claude', 'claude_desktop_config.json');
  const vscodeConfig = path.join(roamingDir, 'Code', 'User', 'mcp.json');
  const codexDir = (!opts.home && process.env.CODEX_HOME) ? process.env.CODEX_HOME : path.join(home, '.codex');

  return [
    {
      id: 'codex',
      name: 'Codex',
      format: 'toml',
      configPath: path.join(codexDir, 'config.toml'),
      skillPaths: [
        path.join(home, '.agents', 'skills', 'context-slim', 'SKILL.md'),
        path.join(home, '.codex', 'skills', 'context-slim', 'SKILL.md')
      ]
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: path.join(home, '.gemini', 'settings.json'),
      skillPaths: [path.join(home, '.gemini', 'skills', 'context-slim', 'SKILL.md')]
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: path.join(home, '.claude.json'),
      skillPaths: [path.join(home, '.claude', 'skills', 'context-slim', 'SKILL.md')]
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: claudeDesktopConfig,
      optionalByDefault: true,
      skillPaths: []
    },
    {
      id: 'cursor',
      name: 'Cursor',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      optionalByDefault: true,
      skillPaths: []
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      optionalByDefault: true,
      skillPaths: [path.join(home, '.gemini', 'antigravity', 'skills', 'context-slim', 'SKILL.md')]
    },
    {
      id: 'vscode',
      name: 'VS Code',
      format: 'json',
      rootKey: 'servers',
      configPath: vscodeConfig,
      optionalByDefault: true,
      skillPaths: []
    }
  ];
}

function assertSafeTargetFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing access to symbolic link or non-file target: ${filePath}`);
  }
}

function readConfigSafe(filePath) {
  assertSafeTargetFile(filePath);
  if (!fs.existsSync(filePath)) return '';
  const st = fs.lstatSync(filePath);
  if (st.size > MAX_CONFIG_BYTES) {
    throw new Error(`Configuration file exceeds ${MAX_CONFIG_BYTES} byte safety limit: ${filePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function writeAtomic(filePath, content) {
  assertSafeTargetFile(filePath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${suffix}.tmp`);
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (!RETRYABLE_FS_CODES.has(err && err.code) || attempt === 2) {
          throw err;
        }
      }
    }
    if (lastError) throw lastError;
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {}
  }
}

function parseJsonObjectSafe(raw, filePath) {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    throw new Error(`Invalid JSON in ${filePath}`);
  }
  if (!isPlainObject(obj)) {
    throw new Error(`Expected top-level JSON object in ${filePath}`);
  }
  return obj;
}

function upsertJsonMcp(configPath, serverName, entry, rootKey = 'mcpServers') {
  if (UNSAFE_KEYS.has(serverName) || UNSAFE_KEYS.has(rootKey)) {
    throw new Error('Unsafe server or root key.');
  }
  const raw = readConfigSafe(configPath);
  const obj = parseJsonObjectSafe(raw, configPath);
  let servers = Object.hasOwn(obj, rootKey) ? obj[rootKey] : undefined;
  if (servers === undefined) {
    servers = {};
    setOwnProperty(obj, rootKey, servers);
  } else if (!isPlainObject(servers)) {
    throw new Error(`Expected "${rootKey}" to be a JSON object in ${configPath}`);
  }
  setOwnProperty(servers, serverName, entry);
  writeAtomic(configPath, JSON.stringify(obj, null, 2) + '\n');
}

function removeJsonMcp(configPath, serverName, rootKey = 'mcpServers') {
  if (!fs.existsSync(configPath)) return false;
  const raw = readConfigSafe(configPath);
  const obj = parseJsonObjectSafe(raw, configPath);
  if (!Object.hasOwn(obj, rootKey) || !isPlainObject(obj[rootKey])) return false;
  if (!Object.hasOwn(obj[rootKey], serverName)) return false;
  delete obj[rootKey][serverName];
  writeAtomic(configPath, JSON.stringify(obj, null, 2) + '\n');
  return true;
}

function escapeTomlString(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function parseTomlDottedHeader(headerText) {
  const segments = [];
  let i = 0;
  const len = headerText.length;

  while (i < len) {
    while (i < len && /\s/.test(headerText[i])) i += 1;
    if (i >= len) break;

    let seg = '';
    const ch = headerText[i];
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        if (headerText[i] === '\\') {
          if (i + 1 >= len) return null;
          const esc = headerText[i + 1];
          const map = { '"': '"', '\\': '\\', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
          if (Object.hasOwn(map, esc)) {
            seg += map[esc];
            i += 2;
            continue;
          }
          if (esc === 'u' || esc === 'U') {
            const hexLen = esc === 'u' ? 4 : 8;
            const hex = headerText.slice(i + 2, i + 2 + hexLen);
            if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
            const cp = Number.parseInt(hex, 16);
            if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
            seg += String.fromCodePoint(cp);
            i += 2 + hexLen;
            continue;
          }
          return null;
        }
        if (headerText[i] === '"') {
          closed = true;
          i += 1;
          break;
        }
        seg += headerText[i];
        i += 1;
      }
      if (!closed) return null;
    } else if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if (headerText[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        seg += headerText[i];
        i += 1;
      }
      if (!closed) return null;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(headerText[i])) i += 1;
      seg = headerText.slice(start, i);
      if (!seg) return null;
    }

    segments.push(seg);
    while (i < len && /\s/.test(headerText[i])) i += 1;
    if (i < len) {
      if (headerText[i] !== '.') return null;
      i += 1;
      while (i < len && /\s/.test(headerText[i])) i += 1;
      if (i >= len) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function parseTomlSectionHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArray = trimmed.startsWith('[[');
  const startIdx = isArray ? 2 : 1;
  let quote = null;
  let escaped = false;

  for (let i = startIdx; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ']') {
      if (isArray) {
        if (trimmed[i + 1] !== ']') return null;
        const rest = trimmed.slice(i + 2).trim();
        if (rest && !rest.startsWith('#')) return null;
        const rawName = trimmed.slice(2, i).trim();
        return { kind: 'array', segments: parseTomlDottedHeader(rawName) };
      }
      const rest = trimmed.slice(i + 1).trim();
      if (rest && !rest.startsWith('#')) return null;
      const rawName = trimmed.slice(1, i).trim();
      return { kind: 'table', segments: parseTomlDottedHeader(rawName) };
    }
  }
  return null;
}

function scanTomlMultilineState(line, initialQuote) {
  let inMultiline = initialQuote;
  let i = 0;
  let quote = null;
  let escaped = false;

  while (i < line.length) {
    if (inMultiline) {
      if (inMultiline === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(inMultiline, i)) {
        i += 3;
        inMultiline = null;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      escaped = true;
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      inMultiline = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      inMultiline = "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    }
    i += 1;
  }
  return inMultiline;
}

function isTargetServerHeader(header, serverName) {
  if (!header || !Array.isArray(header.segments) || header.segments.length < 2) return false;
  return header.segments[0] === 'mcp_servers' && header.segments[1] === serverName;
}

function stripTomlServerSections(existing, serverName) {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const out = [];
  let skipping = false;
  let removed = false;
  let inMultiline = null;

  for (const line of lines) {
    if (!inMultiline) {
      const header = parseTomlSectionHeader(line);
      if (header) {
        skipping = isTargetServerHeader(header, serverName);
        if (skipping) {
          removed = true;
          inMultiline = null;
          continue;
        }
      }
    }
    if (!skipping) out.push(line);
    inMultiline = scanTomlMultilineState(line, inMultiline);
  }
  return { out, eol, removed };
}

function parseTomlSafe(raw, filePath) {
  if (!raw || !raw.trim()) return {};
  try {
    return parseToml(raw);
  } catch (err) {
    const loc = err && err.line ? ` (line ${err.line}, column ${err.column || 1})` : '';
    throw new Error(`Invalid TOML in ${filePath}${loc}`);
  }
}

function withoutTomlServer({ mcp_servers: servers, ...config }, serverName) {
  if (!isPlainObject(servers)) return servers === undefined ? config : { ...config, mcp_servers: servers };
  const { [serverName]: entry, ...otherServers } = servers;
  return Object.keys(otherServers).length ? { ...config, mcp_servers: otherServers } : config;
}

function verifyUnrelatedToml(before, after, serverName, configPath) {
  if (!isDeepStrictEqual(withoutTomlServer(before, serverName), withoutTomlServer(after, serverName))) {
    throw new Error(`Cannot safely update TOML in ${configPath}: unrelated settings would change`);
  }
}

function hasTomlMcp(existing, serverName) {
  if (!existing || !existing.trim()) return false;
  const parsed = parseTomlSafe(existing, 'config.toml');
  return Boolean(parsed && isPlainObject(parsed.mcp_servers) && Object.hasOwn(parsed.mcp_servers, serverName));
}

function upsertTomlMcp(configPath, serverName, entry) {
  if (UNSAFE_KEYS.has(serverName)) throw new Error(`Unsafe server name: ${serverName}`);
  const existing = readConfigSafe(configPath);
  const before = parseTomlSafe(existing, configPath);
  const { out, eol } = stripTomlServerSections(existing, serverName);
  const blockLines = [
    `[mcp_servers.${serverName}]`,
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${entry.args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
    'enabled = true',
    ''
  ];
  const block = blockLines.join(eol);
  const base = out.join(eol).trimEnd();
  const next = base ? `${base}${eol}${eol}${block}` : block;
  const verified = parseTomlSafe(next, configPath);
  if (!verified || !isPlainObject(verified.mcp_servers) || !Object.hasOwn(verified.mcp_servers, serverName)) {
    throw new Error(`Failed to verify updated TOML entry for ${serverName} in ${configPath}`);
  }
  verifyUnrelatedToml(before, verified, serverName, configPath);
  writeAtomic(configPath, next);
}

function removeTomlMcp(configPath, serverName) {
  if (!fs.existsSync(configPath)) return false;
  const existing = readConfigSafe(configPath);
  const before = parseTomlSafe(existing, configPath);
  const { out, eol, removed } = stripTomlServerSections(existing, serverName);
  const base = out.join(eol).trimEnd();
  const next = base ? `${base}${eol}` : '';
  const verified = parseTomlSafe(next, configPath);
  if (verified && isPlainObject(verified.mcp_servers) && Object.hasOwn(verified.mcp_servers, serverName)) {
    throw new Error(`Cannot safely remove [mcp_servers.${serverName}] defined via inline or dotted keys in ${configPath}`);
  }
  if (!removed) return false;
  verifyUnrelatedToml(before, verified, serverName, configPath);
  writeAtomic(configPath, next);
  return true;
}

function selectTargets(targets, clients) {
  if (clients === undefined) {
    return targets;
  }
  if (!Array.isArray(clients)) {
    throw new Error('Client filter must be an array of client IDs.');
  }
  if (clients.length === 0) {
    throw new Error('Client filter cannot be empty.');
  }
  const byId = new Map(targets.map((t) => [t.id, t]));
  const selected = [];
  const unknown = [];
  let hasAll = false;
  for (const rawId of clients) {
    if (typeof rawId !== 'string') {
      throw new Error('Client filter must contain client IDs as strings.');
    }
    const id = rawId.trim();
    if (!id) {
      throw new Error('Client filter contains an empty client ID.');
    }
    if (id === 'all') {
      hasAll = true;
      continue;
    }
    const match = byId.get(id);
    if (!match) unknown.push(id);
    else if (!selected.includes(match)) selected.push(match);
  }
  if (unknown.length > 0) {
    throw new Error(`Unknown client selection. Supported: all, ${targets.map((t) => t.id).join(', ')}`);
  }
  return hasAll ? targets : selected;
}

function installClients(options = {}) {
  const targets = options.targets || getClientTargets(options);
  const selected = selectTargets(targets, options.clients);

  const entry = {
    command: options.nodePath || process.execPath,
    args: [MCP_SERVER_PATH]
  };
  const skillText = fs.existsSync(SKILL_SOURCE) ? fs.readFileSync(SKILL_SOURCE, 'utf8') : '';
  const results = [];

  for (const target of selected) {
    const exists = fs.existsSync(target.configPath) || fs.existsSync(path.dirname(target.configPath));
    if (!exists && !options.forceCreate && target.optionalByDefault) {
      results.push({ id: target.id, name: target.name, skipped: true, reason: 'Client directory not found' });
      continue;
    }

    if (target.format === 'toml') {
      upsertTomlMcp(target.configPath, 'context-slim', entry);
    } else {
      upsertJsonMcp(target.configPath, 'context-slim', entry, target.rootKey || 'mcpServers');
    }

    let skillsWritten = 0;
    if (skillText) {
      for (const sp of target.skillPaths) {
        writeAtomic(sp, skillText);
        skillsWritten += 1;
      }
    }

    results.push({
      id: target.id,
      name: target.name,
      skipped: false,
      configPath: target.configPath,
      skillsWritten
    });
  }

  if (options.installSharedWrapper !== false && process.platform === 'win32') {
    const home = options.home || os.homedir();
    const wrapperDir = path.join(home, 'OpenBot', 'Shared', 'Tools', 'bin');
    if (fs.existsSync(wrapperDir) || options.forceWrapper) {
      const wrapperPath = path.join(wrapperDir, 'context-slim.cmd');
      const cmdContent = `@echo off\r\n"${entry.command}" "${CLI_PATH}" %*\r\n`;
      writeAtomic(wrapperPath, cmdContent);
      results.push({ id: 'shared-path', name: 'Windows PATH Wrapper', skipped: false, configPath: wrapperPath });
    }
  }

  return results;
}

function uninstallClients(options = {}) {
  const targets = options.targets || getClientTargets(options);
  const selected = selectTargets(targets, options.clients);
  const results = [];

  for (const target of selected) {
    let mcpRemoved = false;
    if (target.format === 'toml') {
      mcpRemoved = removeTomlMcp(target.configPath, 'context-slim');
    } else {
      mcpRemoved = removeJsonMcp(target.configPath, 'context-slim', target.rootKey || 'mcpServers');
    }

    let skillsRemoved = 0;
    if (options.removeSkills !== false) {
      for (const sp of target.skillPaths) {
        if (!fs.existsSync(sp)) continue;
        assertSafeTargetFile(sp);
        fs.unlinkSync(sp);
        skillsRemoved += 1;
        const skillDir = path.dirname(sp);
        try {
          if (fs.readdirSync(skillDir).length === 0) fs.rmdirSync(skillDir);
        } catch {}
      }
    }

    results.push({
      id: target.id,
      name: target.name,
      mcpRemoved,
      skillsRemoved,
      configPath: target.configPath
    });
  }

  return results;
}

function checkStatus(targetsOrOpts = getClientTargets()) {
  const targets = Array.isArray(targetsOrOpts)
    ? targetsOrOpts
    : selectTargets(targetsOrOpts.targets || getClientTargets(targetsOrOpts), targetsOrOpts.clients);

  return targets.map((t) => {
    let mcpConfigured = false;
    if (fs.existsSync(t.configPath)) {
      try {
        const raw = readConfigSafe(t.configPath);
        if (t.format === 'toml') {
          mcpConfigured = hasTomlMcp(raw, 'context-slim');
        } else {
          const parsed = parseJsonObjectSafe(raw, t.configPath);
          const rootKey = t.rootKey || 'mcpServers';
          const root = Object.hasOwn(parsed, rootKey) ? parsed[rootKey] : null;
          mcpConfigured = isPlainObject(root) && Object.hasOwn(root, 'context-slim');
        }
      } catch {}
    }
    const skillInstalled = t.skillPaths.length > 0 && t.skillPaths.every((p) => fs.existsSync(p));
    return {
      id: t.id,
      name: t.name,
      configExists: fs.existsSync(t.configPath),
      mcpConfigured,
      skillInstalled
    };
  });
}

module.exports = {
  getClientTargets,
  installClients,
  uninstallClients,
  checkStatus
};
