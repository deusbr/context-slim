#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pkg = require('../package.json');
const {
  compressContent,
  compressPath,
  auditPath,
  detectExternalEngines,
  installClients,
  uninstallClients,
  checkStatus
} = require('../index.cjs');

const VALUE_FLAGS = new Set(['level', 'mode', 'max-tokens', 'format', 'out', 'client', 'text']);
const BOOL_FLAGS = new Set(['copy', 'json', 'stdin', 'help', 'version']);
const VALID_LEVELS = new Set(['light', 'balanced', 'aggressive']);
const VALID_MODES = new Set(['auto', 'hybrid', 'standalone']);
const VALID_FORMATS = new Set(['auto', 'code', 'json', 'log', 'csv', 'markdown', 'text']);

function copyToClipboard(text) {
  if (process.platform === 'win32') {
    execFileSync('clip.exe', [], { input: text, encoding: 'utf8', windowsHide: true });
    return true;
  }
  if (process.platform === 'darwin') {
    execFileSync('pbcopy', [], { input: text, encoding: 'utf8' });
    return true;
  }
  try {
    execFileSync('xclip', ['-selection', 'clipboard'], { input: text, encoding: 'utf8' });
    return true;
  } catch {
    execFileSync('xsel', ['--clipboard', '--input'], { input: text, encoding: 'utf8' });
    return true;
  }
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token !== '-') {
        const flagName = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
        throw new Error(`Unknown option: ${flagName}`);
      }
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    const key = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const inlineVal = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (VALUE_FLAGS.has(key)) {
      if (key === 'client' && Object.hasOwn(flags, key)) {
        throw new Error('Use --client once with a comma-separated list.');
      }
      if (inlineVal !== undefined) {
        if (inlineVal === '' && key === 'max-tokens') {
          throw new Error('--max-tokens requires a non-negative integer (0 disables the limit).');
        }
        if (inlineVal === '' && key === 'client') {
          throw new Error('Flag --client requires a non-empty client name or comma-separated list.');
        }
        flags[key] = inlineVal;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next === '--' || (next.startsWith('-') && next !== '-' && key !== 'text')) {
        if (key === 'max-tokens') {
          throw new Error('--max-tokens requires a non-negative integer (0 disables the limit).');
        }
        throw new Error(`Flag --${key} requires a value.`);
      }
      flags[key] = next;
      i += 1;
      continue;
    }

    if (BOOL_FLAGS.has(key)) {
      if (inlineVal !== undefined) {
        throw new Error(`Flag --${key} does not take a value.`);
      }
      flags[key] = true;
      continue;
    }

    throw new Error(`Unknown option: --${key}`);
  }
  return { positionals, flags };
}

function writeOutputFile(outPath, content) {
  const resolved = path.resolve(outPath);
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to write to symbolic link or non-file path: ${resolved}`);
    }
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
  });
}

function printHelp() {
  console.log(`context-slim v${pkg.version} — Universal Token-Saving Compressor

Usage:
  context-slim pack <path...> [--level light|balanced|aggressive] [--mode auto|hybrid|standalone] [--max-tokens N] [--copy] [--out file] [--json]
  context-slim text [--text "..." | --stdin] [--format auto|code|json|log|csv|markdown|text] [--level ...] [--max-tokens N] [--copy] [--out file] [--json]
  context-slim inspect <path...> [--level ...] [--json]
  context-slim engines [--json]
  context-slim install [--client all|codex|gemini|claude-code|claude-desktop|cursor|antigravity|vscode]
  context-slim uninstall [--client all|codex|gemini|claude-code|claude-desktop|cursor|antigravity|vscode]
  context-slim status [--client ...] [--json]`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return;
  }
  if (args[0] === '--version' || args[0] === '-v') {
    console.log(pkg.version);
    return;
  }
  if (args[0].startsWith('-')) {
    const flagName = args[0].includes('=') ? args[0].slice(0, args[0].indexOf('=')) : args[0];
    throw new Error(`Unknown option: ${flagName}`);
  }

  const cmd = args[0];
  const { positionals, flags } = parseFlags(args.slice(1));
  if (flags.help) {
    printHelp();
    return;
  }
  if (flags.version) {
    console.log(pkg.version);
    return;
  }

  const level = flags.level === undefined ? 'balanced' : flags.level;
  const mode = flags.mode === undefined ? 'auto' : flags.mode;
  const rawBudget = flags['max-tokens'];
  const maxTokens = rawBudget === undefined ? 0 : Number(rawBudget);

  if (!VALID_LEVELS.has(level)) {
    throw new Error('Invalid --level. Expected light, balanced, or aggressive.');
  }
  if (!VALID_MODES.has(mode)) {
    throw new Error('Invalid --mode. Expected auto, hybrid, or standalone.');
  }
  if (flags.format !== undefined && !VALID_FORMATS.has(flags.format)) {
    throw new Error('Invalid --format. Expected auto, code, json, log, csv, markdown, or text.');
  }
  if (rawBudget !== undefined && (!/^\d+$/.test(rawBudget) || !Number.isSafeInteger(maxTokens))) {
    throw new Error('--max-tokens requires a non-negative integer (0 disables the limit).');
  }

  let clientList;
  if (flags.client !== undefined) {
    const parts = String(flags.client).split(',').map((item) => item.trim());
    if (parts.length === 0 || parts.some((item) => item === '')) {
      throw new Error('Flag --client requires a non-empty client name or comma-separated list.');
    }
    clientList = parts;
  }

  if (cmd === 'engines') {
    const engines = detectExternalEngines();
    console.log(JSON.stringify(engines, null, 2));
    return;
  }

  if (cmd === 'status') {
    console.log(JSON.stringify(checkStatus({ clients: clientList }), null, 2));
    return;
  }

  if (cmd === 'install') {
    const clients = clientList !== undefined ? clientList : ['all'];
    const res = installClients({ clients });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'uninstall') {
    const clients = clientList !== undefined ? clientList : ['all'];
    const res = uninstallClients({ clients });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'inspect') {
    if (positionals.length === 0) throw new Error('Provide at least one file or directory path.');
    const audits = positionals.map((p) => auditPath(p, { level }));
    if (flags.json) {
      console.log(JSON.stringify(audits.length === 1 ? audits[0] : audits, null, 2));
      return;
    }
    for (const a of audits) {
      console.log(`${a.target} (${a.type}, files=${a.fileCount}): ${a.stats.beforeTokens} -> ${a.stats.afterTokens} tokens (saved ${a.stats.savedTokens}, ${a.stats.savedPercent}%)`);
      if (a.topFiles && a.topFiles.length) {
        for (const f of a.topFiles.slice(0, 5)) {
          console.log(`  - ${f.file}: ${f.beforeTokens} -> ${f.afterTokens} tok (-${f.savedPercent}%)`);
        }
      }
    }
    return;
  }

  if (cmd === 'text') {
    const raw = flags.text !== undefined ? String(flags.text) : await readStdin();
    if (!raw) throw new Error('Provide --text "..." or pipe text via stdin.');
    const res = compressContent(raw, { level, mode, maxTokens, format: flags.format || 'auto' });
    if (flags.copy) copyToClipboard(res.content);
    if (flags.out) writeOutputFile(flags.out, res.content);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      process.stdout.write(res.content + '\n');
      process.stderr.write(`[context-slim] ${res.format}/${res.engine}: ${res.stats.beforeTokens} -> ${res.stats.afterTokens} tokens (-${res.stats.savedPercent}%)\n`);
    }
    return;
  }

  if (cmd === 'pack') {
    if (positionals.length === 0) throw new Error('Provide at least one file or directory path.');
    const outputs = positionals.map((p) => compressPath(p, { level, mode, maxTokens }));
    const combinedContent = outputs.length === 1
      ? outputs[0].content
      : outputs.map((o) => `=== ${o.target} (${o.engine}) ===\n${o.content}`).join('\n\n');

    if (flags.copy) copyToClipboard(combinedContent);
    if (flags.out) writeOutputFile(flags.out, combinedContent);

    if (flags.json) {
      console.log(JSON.stringify(outputs.length === 1 ? outputs[0] : outputs, null, 2));
      return;
    }
    process.stdout.write(combinedContent + '\n');
    for (const o of outputs) {
      process.stderr.write(`[context-slim] ${o.target} (${o.engine}): ${o.stats.beforeTokens} -> ${o.stats.afterTokens} tokens (-${o.stats.savedPercent}%)\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
