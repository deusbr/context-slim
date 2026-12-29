'use strict';

// Regression tests: compression must never delete code that only looks like a comment.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { compressContent } = require('../index.cjs');

function slim(source, filePath, level = 'balanced') {
  return compressContent(source, { format: 'code', level, mode: 'standalone', filePath }).content;
}

function assertIntact(source, filePath, level) {
  assert.equal(slim(source, filePath, level).trimEnd(), source.trimEnd());
}

test('non C-style languages keep //, /* and URLs', () => {
  assertIntact('def pages(items, extra):\n    return items // 10 + extra\n', 'a.py');
  assertIntact('api:\n  url: https://example.com/api\n  retries: 3\n', 'a.yaml');
  assertIntact('#!/bin/sh\nrm -rf build/*\necho done\n', 'a.sh');
  assertIntact('Get-ChildItem logs/*\nWrite-Host ok\n', 'a.ps1');
  assertIntact("Dir.glob('src/*')\nputs total // 2\n", 'a.rb');
  assertIntact('url = "x"\n# see //server/share and dir/*\nn = 1\n', 'a.toml');
});

test('JavaScript regex literals, nested templates and URLs survive', () => {
  const samples = [
    String.raw`const clean = s.replace(/https?:\/\//, '');`,
    'const q = s.replace(/"/g, \'x\'); const u = "http://a.io";',
    'const any = /[/*]+/.test(s); const kept = 1;',
    'function f(s) { return /\'/.test(s) ? "//a" : "b"; }',
    'const u = `${s ? `//cdn.io/a` : ""}`; const z = `${ { a: 1 }.a }//b`;'
  ];
  for (const sample of samples) {
    assertIntact(`${sample}\n`, 'a.js');
    new vm.Script(slim(`${sample}\n`, 'a.js'));
  }
  assertIntact('return <p>See https://example.com/docs now</p>;\n', 'a.jsx');
});

test('real comments are still removed in C-style languages', () => {
  const js = [
    '// header comment',
    '/* block comment */',
    'const half = total / 2; // trailing comment',
    'const re = /ab+c/g; /* inline */ const x = `v=${half /* note */}`; // end',
    'const y = typeof/*gap*/half;',
    ''
  ].join('\n');
  const out = slim(js, 'a.js');
  assert.doesNotMatch(out, /comment|inline|note|gap|\/\/ end/);
  assert.match(out, /const half = total \/ 2;/);
  assert.match(out, /\/ab\+c\/g;/);
  assert.match(out, /typeof half/);
  new vm.Script(out);

  for (const file of ['a.go', 'a.rs', 'a.java', 'a.cs', 'a.c']) {
    const cleaned = slim('// drop me\nint x = 1; /* drop me too */\n', file);
    assert.doesNotMatch(cleaned, /drop me/, file);
    assert.match(cleaned, /int x = 1;/, file);
  }
});

test('apostrophes do not leak across lines; PHP multi-line strings survive', () => {
  const rust = 'fn f<\'a>(x: &\'a str, y: &\'a str) {}\nlet g = "src/*";\nlet c = \'x\';\n/* doc */\n';
  const out = slim(rust, 'a.rs');
  assert.match(out, /let g = "src\/\*";\nlet c = 'x';/);
  assert.doesNotMatch(out, /doc/);
  assertIntact("$s = 'line one\n//server/share';\n$n = 1;\n", 'a.php');
  assertIntact('p := `C:\\`\nu := "//host/x"\n', 'a.go');
});

test('an unterminated block comment marker keeps the rest of the file', () => {
  assertIntact('int a = 1;\n/* never closed\nint b = 2;\n', 'a.c');
});

test('unknown language only strips whole-line comments', () => {
  const python = 'import os\nimport sys\ndef half(n):\n    return n // 2\n';
  assertIntact(python);
  assertIntact('cp build/* out/\necho ok\n');
  const out = slim('// whole line\n/* block */\nconst a = 1; // kept when language is unknown\n');
  assert.doesNotMatch(out, /whole line|block/);
  assert.match(out, /const a = 1;/);
});

test('aggressive level keeps significant indentation', () => {
  const python = 'def f(x):\n    if x:\n        return 1\n    return 0\n';
  assertIntact(python, 'a.py', 'aggressive');
  assertIntact('a:\n    b:\n        c: 1\n', 'a.yml', 'aggressive');
});

test('a backslash before CRLF continues the string', () => {
  for (const file of ['a.js', 'a.c']) {
    const source = [String.raw`const s = "abc ` + '\\', '//cdn.example.com/x";', 'const g = "build/*";', '/* c */', 'const KEEP = 1;', ''].join('\r\n');
    const out = slim(source, file);
    assert.match(out, /\/\/cdn\.example\.com\/x";/, file);
    assert.match(out, /const g = "build\/\*";/, file);
    assert.match(out, /const KEEP = 1;/, file);
  }
});

test('division is not read as a regex literal', () => {
  const tail = " / n, u = 'a/b', v = '//cdn.example.com/x';";
  const samples = [
    ['const r = i++', 'a.js'],
    ['const r = i--', 'a.js'],
    ['const r = total!', 'a.ts'],
    ['const r = items[0]!!', 'a.ts'],
    ['const r = stats.new', 'a.js'],
    ['const r = stats?.in', 'a.js'],
    ['const r = this.#return', 'a.js'],
    ['const r = $in', 'a.js'],
    ['const r = stats.\nnew', 'a.js'],
    ['const r = maçãin', 'a.js'],
    ["const r = 'x'!", 'a.ts'],
    ['const r = total !', 'a.ts'],
    [`const r = total\n${' '.repeat(40)}`, 'a.js']
  ];
  for (const [head, file] of samples) {
    const source = `${head}${tail}\nconst g = 'src/*';\n/* c */\nconst KEEP = 1;\n`;
    const out = slim(source, file);
    assert.ok(out.includes("v = '//cdn.example.com/x';"), `${head}: ${out}`);
    assert.ok(out.includes("const g = 'src/*';"), head);
    assert.ok(out.includes('const KEEP = 1;'), head);
  }
  assert.equal(slim("const r = i++ / n; // drop a/b\n", 'a.js').trimEnd(), 'const r = i++ / n;');
});

test('regex literals after prefix operators and keywords still survive', () => {
  const samples = [
    String.raw`const a = !/\/\//.test(s);`,
    String.raw`const b = !!/'/.test(s), u = "//x";`,
    String.raw`function f(s) { return!/'/.test(s) ? "//a" : "b"; }`,
    String.raw`function f2(s) { return ! /'/.test(s) ? "//a" : "b"; }`,
    String.raw`function* g() { yield /'/; } const u = "//x";`,
    String.raw`const c = [.../'/.source], u = "//x";`,
    String.raw`async function h(xs) { return [...await /'/.source]; }`,
    String.raw`async function h2() { return [...` + '\n' + String.raw`await /'/.source]; }`
  ];
  for (const sample of samples) {
    assertIntact(`${sample}\n`, 'a.js');
    new vm.Script(slim(`${sample}\n`, 'a.js'));
  }
});

test('a self-closing JSX tag or expression division after an expression is not a regex', () => {
  const source = "const v = <A b={c} /> || <D e='//cdn.example.com/x' />;\nconst r = <b>{used} / <i t='//x/y'>t</i></b>;\n";
  assertIntact(source, 'a.jsx');
  const jsxDiv = [
    'const e = <p>{n}/{max} <img src="/a.png" /> <input accept="image/*" /></p>;',
    'const KEEP = 1;',
    '/* c */',
    ''
  ].join('\n');
  const out = slim(jsxDiv, 'a.jsx');
  assert.match(out, /accept="image\/\*"/);
  assert.match(out, /const KEEP = 1;/);
  assert.doesNotMatch(out, /\/\* c \*\//);

  const jsxAlt = '<p>{done}/{total} <img src="/a.png" alt="see //docs" /></p>;\nconst KEEP = 1;\n';
  assertIntact(jsxAlt, 'a.jsx');
});

test('Rust lifetimes do not open a string', () => {
  assertIntact('const A: &\'static str = "first\n// still string\nlast";\n', 'a.rs');
  assertIntact('fn f<\'a>(x: &\'a str) -> &\'a str { "src/*" }\n', 'a.rs');
  const chars = String.raw`let q = '"'; let e = '\''; let k = '\\'; let u = '\u{1F600}'; let s = '😀'; let b = b'/'; let url = "//x";` + '\n';
  assertIntact(chars, 'a.rs');
  assert.equal(slim("fn f(x: &'static str) {} // drop\n", 'a.rs').trimEnd(), "fn f(x: &'static str) {}");
});

test('.mts and .cts are treated as TypeScript', () => {
  for (const file of ['a.mts', 'a.cts']) {
    assert.equal(slim('const a = 1; // drop\n', file).trimEnd(), 'const a = 1;', file);
  }
});

test('pathological input stays fast', () => {
  const cases = [
    ['=/['.repeat(34000), 'a.js'],
    [`a${' '.repeat(100000)}b`, 'a.vue'],
    [`a${' '.repeat(100000)}b`, 'a.js']
  ];
  for (const [source, file] of cases) {
    const started = process.hrtime.bigint();
    slim(source, file);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2500, `${file}: ${ms.toFixed(0)} ms`);
  }
});
