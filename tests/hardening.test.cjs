'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const {
  compressContent,
  compressPath,
  auditPath,
  getClientTargets,
  installClients,
  uninstallClients,
  checkStatus
} = require('../index.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'context-slim-hardening-'));
}

test('summarizeJsonValue handles __proto__ and constructor keys without prototype pollution', () => {
  const payload = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}},"ok":42}';
  const res = compressContent(payload, { format: 'json', level: 'balanced', mode: 'standalone' });
  assert.equal(({}).polluted, undefined);
  assert.match(res.content, /"__proto__"/);
  assert.match(res.content, /"ok":42/);
});

test('aggressive compressCode counts non-empty cleaned lines before triggering skeleton mode', () => {
  const comments = Array.from({ length: 45 }, (_, i) => `// explanatory comment ${i}`).join('\n');
  const code = `${comments}\nfunction add(a, b) {\n  return a + b;\n}\n`;
  const res = compressContent(code, { format: 'code', level: 'aggressive', mode: 'standalone', filePath: 'calc.js' });
  assert.equal(res.engine, 'builtin-code');
  assert.match(res.content, /return a \+ b;/);
});

test('compressPath and auditPath reject empty or missing paths cleanly', () => {
  assert.throws(() => compressPath(''), /required/);
  assert.throws(() => auditPath('   '), /required/);
});

test('installClients, checkStatus, and uninstallClients handle all 7 clients, TOML multiline/comments, and JSON validation', () => {
  const dir = makeTempDir();
  try {
    const home = path.join(dir, 'home');
    const appdata = path.join(dir, 'appdata');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
    fs.mkdirSync(path.join(appdata, 'Code', 'User'), { recursive: true });

    const tomlPath = path.join(home, '.codex', 'config.toml');
    fs.writeFileSync(
      tomlPath,
      [
        '# [mcp_servers.context-slim]',
        'prompt = """',
        '[mcp_servers.context-slim]',
        'inside multiline string',
        '"""',
        '[mcp_servers.other]',
        'command = "node"',
        ''
      ].join('\r\n'),
      'utf8'
    );

    const targets = getClientTargets({ home, appdata, platform: 'win32' });
    assert.equal(checkStatus(targets).find((s) => s.id === 'codex').mcpConfigured, false);

    const installed = installClients({ targets, installSharedWrapper: false });
    assert.equal(installed.find((r) => r.id === 'antigravity').skipped, false);
    assert.equal(installed.find((r) => r.id === 'vscode').skipped, false);

    const vscodeJson = JSON.parse(fs.readFileSync(path.join(appdata, 'Code', 'User', 'mcp.json'), 'utf8'));
    assert.ok(vscodeJson.servers['context-slim']);
    assert.equal(vscodeJson.mcpServers, undefined);

    const tomlAfterInstall = fs.readFileSync(tomlPath, 'utf8');
    assert.ok(tomlAfterInstall.includes('\r\n'));
    assert.match(tomlAfterInstall, /inside multiline string/);
    assert.match(tomlAfterInstall, /\[mcp_servers\.other\]/);
    assert.equal(checkStatus(targets).find((s) => s.id === 'codex').mcpConfigured, true);
    assert.equal(checkStatus(targets).find((s) => s.id === 'vscode').mcpConfigured, true);
    assert.equal(checkStatus(targets).find((s) => s.id === 'antigravity').skillInstalled, true);

    const removed = uninstallClients({ targets, clients: ['codex', 'vscode', 'antigravity'] });
    assert.equal(removed.find((r) => r.id === 'codex').mcpRemoved, true);
    assert.equal(removed.find((r) => r.id === 'vscode').mcpRemoved, true);
    assert.equal(removed.find((r) => r.id === 'antigravity').skillsRemoved, 1);
    assert.equal(checkStatus(targets).find((s) => s.id === 'codex').mcpConfigured, false);
    assert.match(fs.readFileSync(tomlPath, 'utf8'), /inside multiline string/);

    // Invalid JSON rootKey array must throw instead of silently corrupting
    const badJsonPath = path.join(home, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(badJsonPath), { recursive: true });
    fs.writeFileSync(badJsonPath, '{"mcpServers": []}\n', 'utf8');
    assert.throws(
      () => installClients({ targets, clients: ['cursor'], installSharedWrapper: false }),
      /Expected "mcpServers" to be a JSON object/
    );

    assert.throws(
      () => installClients({ targets, clients: ['nonexistent'], installSharedWrapper: false }),
      /Unknown client/
    );

    // Symlink target protection (skip symlink creation if Windows denies unprivileged symlinks)
    const realTarget = path.join(dir, 'real-settings.json');
    fs.writeFileSync(realTarget, '{}', 'utf8');
    const geminiPath = path.join(home, '.gemini', 'settings.json');
    fs.unlinkSync(geminiPath);
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realTarget, geminiPath, 'file');
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      assert.throws(
        () => installClients({ targets, clients: ['gemini'], installSharedWrapper: false }),
        /symbolic link/
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server handles ping, invalid JSON-RPC messages, unknown tools, and invalid arguments safely', async () => {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../bin/mcp-server.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP timeout')), 4000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const l of lines) {
        if (!l.trim()) continue;
        responses.push(JSON.parse(l));
        if (responses.length === 6) {
          clearTimeout(timer);
          resolve();
        }
      }
    });

    child.stdin.write('{bad json\n');
    child.stdin.write('[]\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slim_text', arguments: { content: 'hi', extra: 1 } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'slim_file', arguments: { path: __filename, maxTokens: 10 } } }) + '\n');
  });

  child.kill();
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[1].error.code, -32600);
  assert.deepEqual(responses[2].result, {});
  assert.equal(responses[3].error.code, -32601);
  assert.equal(responses[4].result.isError, true);
  assert.match(responses[4].result.content[0].text, /Unknown argument/);
  assert.equal(responses[5].result.isError, true);
  assert.match(responses[5].result.content[0].text, /maxTokens must be an integer >= 50/);
});

test('CLI supports --flag=value, --out directory creation, and rejects invalid or unknown flags', () => {
  const dir = makeTempDir();
  try {
    const cli = path.resolve(__dirname, '../bin/context-slim.cjs');
    const outFile = path.join(dir, 'nested', 'out.txt');
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));

    const versionOut = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(versionOut, pkg.version);

    const textOut = execFileSync(
      process.execPath,
      [cli, 'text', '--text={"a":1,"b":[1,2,3,4,5]}', '--format=json', '--level=balanced', `--out=${outFile}`, '--json'],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(textOut);
    assert.equal(parsed.format, 'json');
    assert.equal(fs.readFileSync(outFile, 'utf8'), parsed.content);

    for (const badArgs of [
      ['text', '--text=hi', '--bogus=secret'],
      ['text', '--text=hi', '--level=ultra'],
      ['text', '--text=hi', '--mode=nope'],
      ['text', '--text=hi', '--format=xml'],
      ['pack', '--level'],
      ['install', '--client=unknown']
    ]) {
      assert.throws(
        () => execFileSync(process.execPath, [cli, ...badArgs], { stdio: ['pipe', 'pipe', 'pipe'] }),
        (err) => err.status !== 0 && !String(err.stderr || '').includes('secret')
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex TOML handles Unicode-escaped quoted headers and rejects unsafe inline redefinitions without corrupting files', () => {
  const dir = makeTempDir();
  try {
    const { parse: parseToml } = require('../lib/vendor/smol-toml.cjs');
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const tomlPath = path.join(home, '.codex', 'config.toml');
    const original = [
      '# keep this comment',
      '[mcp_servers."context\\u002dslim"]',
      'command = "old-node"',
      'args = ["old.cjs"]',
      '',
      '[mcp_servers."\\U00000063ontext-slim".env]',
      'FOO = "bar"',
      '',
      '[mcp_servers.other]',
      'command = "node"',
      ''
    ].join('\n');
    fs.writeFileSync(tomlPath, original, 'utf8');

    const targets = getClientTargets({ home, appdata: path.join(dir, 'appdata'), platform: 'win32' });
    assert.equal(checkStatus({ targets, clients: ['codex'] })[0].mcpConfigured, true);

    installClients({ targets, clients: ['codex'], installSharedWrapper: false });
    const afterInstall = fs.readFileSync(tomlPath, 'utf8');
    const parsedInstall = parseToml(afterInstall);
    assert.ok(parsedInstall.mcp_servers['context-slim']);
    assert.equal(parsedInstall.mcp_servers.other.command, 'node');
    assert.match(afterInstall, /# keep this comment/);
    assert.equal(checkStatus({ targets, clients: ['codex'] })[0].mcpConfigured, true);

    const removed = uninstallClients({ targets, clients: ['codex'] });
    assert.equal(removed[0].mcpRemoved, true);
    const afterRemove = fs.readFileSync(tomlPath, 'utf8');
    const parsedRemove = parseToml(afterRemove);
    assert.equal(parsedRemove.mcp_servers['context-slim'], undefined);
    assert.equal(checkStatus({ targets, clients: ['codex'] })[0].mcpConfigured, false);

    // Inline table definition under [mcp_servers] must fail safely without corrupting file
    const inlineOriginal = '[mcp_servers]\ncontext-slim = { command = "node" }\n';
    fs.writeFileSync(tomlPath, inlineOriginal, 'utf8');
    assert.throws(
      () => installClients({ targets, clients: ['codex'], installSharedWrapper: false }),
      /Invalid TOML/
    );
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), inlineOriginal);
    assert.throws(
      () => uninstallClients({ targets, clients: ['codex'] }),
      /Cannot safely remove/
    );
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), inlineOriginal);
    const malformed = '[mcp_servers.secret-marker]\ncommand = "node"\ncommand = "other"\n';
    fs.writeFileSync(tomlPath, malformed, 'utf8');
    assert.throws(
      () => installClients({ targets, clients: ['codex'], installSharedWrapper: false }),
      (err) => /Invalid TOML/.test(err.message) && !err.message.includes('secret-marker')
    );
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), malformed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Client filter validation rejects empty filters and mixed all,typo in API and CLI', () => {
  const dir = makeTempDir();
  try {
    const cli = path.resolve(__dirname, '../bin/context-slim.cjs');
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const targets = getClientTargets({ home, appdata: path.join(dir, 'appdata'), platform: 'win32' });
    const childEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(dir, 'appdata'),
      CODEX_HOME: path.join(home, '.codex')
    };
    installClients({ targets, clients: ['codex'], installSharedWrapper: false });
    const codex = targets.find((target) => target.id === 'codex');
    const configBefore = fs.readFileSync(codex.configPath, 'utf8');

    for (const badFilter of [null, [], [''], ['codex', ''], ['all', 'typo'], [42], 'codex']) {
      assert.throws(() => checkStatus({ targets, clients: badFilter }));
      assert.throws(() => installClients({ targets, clients: badFilter, installSharedWrapper: false }));
      assert.throws(() => uninstallClients({ targets, clients: badFilter }));
    }

    for (const args of [
      ['status', '--client='],
      ['status', '--client=,'],
      ['status', '--client=all,typo'],
      ['uninstall', '--client='],
      ['uninstall', '--client=all,typo'],
      ['uninstall', '--client=all,typo', '--client=all'],
      ['install', '--client=codex,']
    ]) {
      assert.throws(
        () => execFileSync(process.execPath, [cli, ...args], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] }),
        (err) => err.status !== 0
      );
    }
    assert.equal(fs.readFileSync(codex.configPath, 'utf8'), configBefore);
    assert.ok(codex.skillPaths.every((file) => fs.existsSync(file)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI respects -- before --version/--help and suppresses secret echoes in errors', () => {
  const dir = makeTempDir();
  try {
    const cli = path.resolve(__dirname, '../bin/context-slim.cjs');
    const verFile = path.join(dir, '--version');
    const helpFile = path.join(dir, '--help');
    fs.writeFileSync(verFile, 'function hello() { return 123; }\n', 'utf8');
    fs.writeFileSync(helpFile, 'function world() { return 456; }\n', 'utf8');

    const outVer = execFileSync(process.execPath, [cli, 'pack', '--json', '--', '--version'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    assert.equal(fs.realpathSync(JSON.parse(outVer).target), fs.realpathSync(verFile));

    const outHelp = execFileSync(process.execPath, [cli, 'pack', '--json', '--', '--help'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    assert.equal(fs.realpathSync(JSON.parse(outHelp).target), fs.realpathSync(helpFile));

    for (const badArgs of [
      ['text', '--text=hi', '--level=SECRET_VAL'],
      ['text', '--text=hi', '--mode=SECRET_VAL'],
      ['text', '--text=hi', '--format=SECRET_VAL'],
      ['text', '--text=hi', '--max-tokens=SECRET_VAL'],
      ['--unknown=SECRET_VAL']
    ]) {
      assert.throws(
        () => execFileSync(process.execPath, [cli, ...badArgs], { stdio: ['pipe', 'pipe', 'pipe'] }),
        (err) => err.status !== 0 && !String(err.stderr || '').includes('SECRET_VAL')
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server validates jsonrpc 2.0, request id types, and avoids echoing invalid JSON input', async () => {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../bin/mcp-server.cjs')], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP timeout')), 4000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const l of lines) {
        if (!l.trim()) continue;
        responses.push(JSON.parse(l));
        if (responses.length === 9) {
          clearTimeout(timer);
          resolve();
        }
      }
    });

    child.stdin.write('{bad "SECRET_MARKER"\n');
    child.stdin.write(JSON.stringify({ id: 1, method: 'ping' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: true, method: 'ping' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'notifications/initialized' }) + '\n');
    for (const id of [1.5, -0.5, 0, '1.5']) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n');
    }
  });

  child.kill();
  assert.equal(responses[0].error.code, -32700);
  assert.equal(JSON.stringify(responses[0]).includes('SECRET_MARKER'), false);
  assert.equal(responses[1].error.code, -32600);
  assert.equal(responses[2].error.code, -32600);
  assert.equal(responses[3].error.code, -32600);
  assert.equal(responses[4].error.code, -32600);
  for (const response of responses.slice(5, 7)) {
    assert.equal(response.error?.code, -32600);
    assert.equal(response.id, null);
  }
  assert.deepEqual(responses[7], { jsonrpc: '2.0', id: 0, result: {} });
  assert.deepEqual(responses[8], { jsonrpc: '2.0', id: '1.5', result: {} });
});

test('vendored smol-toml matches documented SHA-256', () => {
  const crypto = require('node:crypto');
  const buf = fs.readFileSync(path.resolve(__dirname, '../lib/vendor/smol-toml.cjs'), 'utf8').replace(/\r\n/g, '\n');
  const sha = crypto.createHash('sha256').update(Buffer.from(buf, 'utf8')).digest('hex');
  assert.equal(sha, 'f9029370259e9a43a2f3e64fa1d39e72f3598188380ace83a0abb8261fa33555');
});
