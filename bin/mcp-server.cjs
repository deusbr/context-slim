#!/usr/bin/env node
'use strict';

const readline = require('node:readline');
const pkg = require('../package.json');
const { compressContent, compressPath, auditPath } = require('../index.cjs');

const VALID_LEVELS = new Set(['light', 'balanced', 'aggressive']);
const VALID_FORMATS = new Set(['auto', 'code', 'json', 'log', 'csv', 'markdown', 'text']);

// Ultra-lean schema definitions (<= 3 tools) to avoid MCP Schema Bloat
const TOOLS = [
  {
    name: 'slim_audit',
    description: 'Estimate token size and savings for a file or folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        level: { type: 'string', enum: ['light', 'balanced', 'aggressive'] }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'slim_file',
    description: 'Compress a file or folder before reading to save tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        level: { type: 'string', enum: ['light', 'balanced', 'aggressive'] },
        maxTokens: { type: 'integer', minimum: 50 }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'slim_text',
    description: 'Compress raw text, logs, JSON, or code snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        format: { type: 'string', enum: ['auto', 'code', 'json', 'log', 'csv', 'markdown', 'text'] },
        level: { type: 'string', enum: ['light', 'balanced', 'aggressive'] },
        maxTokens: { type: 'integer', minimum: 50 }
      },
      required: ['content'],
      additionalProperties: false
    }
  }
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function assertAllowedKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown argument: ${key}`);
    }
  }
}

function assertOptionalLevel(args) {
  if (!Object.hasOwn(args, 'level') || args.level === undefined) return undefined;
  if (typeof args.level !== 'string' || !VALID_LEVELS.has(args.level)) {
    throw new Error('level must be one of: light, balanced, aggressive');
  }
  return args.level;
}

function assertOptionalMaxTokens(args) {
  if (!Object.hasOwn(args, 'maxTokens') || args.maxTokens === undefined) return undefined;
  if (!Number.isInteger(args.maxTokens) || args.maxTokens < 50) {
    throw new Error('maxTokens must be an integer >= 50');
  }
  return args.maxTokens;
}

function respond(id, result) {
  if (id === undefined) return;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function respondError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } }) + '\n');
}

function handleToolCall(name, args) {
  if (!isPlainObject(args)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  if (name === 'slim_audit') {
    assertAllowedKeys(args, new Set(['path', 'level']));
    if (typeof args.path !== 'string' || !args.path.trim()) {
      throw new Error('path must be a non-empty string.');
    }
    return auditPath(args.path, { level: assertOptionalLevel(args) });
  }
  if (name === 'slim_file') {
    assertAllowedKeys(args, new Set(['path', 'level', 'maxTokens']));
    if (typeof args.path !== 'string' || !args.path.trim()) {
      throw new Error('path must be a non-empty string.');
    }
    return compressPath(args.path, {
      level: assertOptionalLevel(args),
      maxTokens: assertOptionalMaxTokens(args)
    });
  }
  if (name === 'slim_text') {
    assertAllowedKeys(args, new Set(['content', 'format', 'level', 'maxTokens']));
    if (typeof args.content !== 'string') {
      throw new Error('content must be a string.');
    }
    let format;
    if (Object.hasOwn(args, 'format') && args.format !== undefined) {
      if (typeof args.format !== 'string' || !VALID_FORMATS.has(args.format)) {
        throw new Error('format must be one of: auto, code, json, log, csv, markdown, text');
      }
      format = args.format;
    }
    return compressContent(args.content, {
      format,
      level: assertOptionalLevel(args),
      maxTokens: assertOptionalMaxTokens(args)
    });
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32601 });
}

function isValidRequestId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function handleMessage(msg) {
  if (!isPlainObject(msg)) {
    return respondError(null, -32600, 'Invalid Request');
  }
  const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
  if (hasId && !isValidRequestId(msg.id)) {
    return respondError(null, -32600, 'Invalid Request');
  }
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
    return respondError(hasId ? msg.id : null, -32600, 'Invalid Request');
  }
  if (msg.method.startsWith('notifications/')) {
    if (hasId) respondError(msg.id, -32600, 'Invalid Request');
    return;
  }
  if (!hasId) {
    return;
  }
  if (msg.method === 'initialize') {
    return respond(msg.id, {
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'context-slim', version: pkg.version },
      capabilities: { tools: {} }
    });
  }
  if (msg.method === 'ping') {
    return respond(msg.id, {});
  }
  if (msg.method === 'tools/list') {
    return respond(msg.id, { tools: TOOLS });
  }
  if (msg.method === 'tools/call') {
    if (!isPlainObject(msg.params) || typeof msg.params.name !== 'string') {
      return respondError(msg.id, -32602, 'Invalid params: tool name is required.');
    }
    const { name } = msg.params;
    const args = Object.hasOwn(msg.params, 'arguments') && msg.params.arguments !== undefined
      ? msg.params.arguments
      : {};
    try {
      const payload = handleToolCall(name, args);
      return respond(msg.id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
      });
    } catch (err) {
      if (err && err.code === -32601) {
        return respondError(msg.id, -32601, err.message);
      }
      return respond(msg.id, {
        isError: true,
        content: [{ type: 'text', text: err.message }]
      });
    }
  }
  if (msg.id !== undefined) {
    respondError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleMessage(JSON.parse(trimmed));
  } catch {
    respondError(null, -32700, 'Parse error: Invalid JSON payload');
  }
});
rl.on('close', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
