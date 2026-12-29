# context-slim

[![context-slim MCP server](https://glama.ai/mcp/servers/@deusbr/context-slim/badges/score.svg)](https://glama.ai/mcp/servers/@deusbr/context-slim)

[![CI](https://github.com/deusbr/context-slim/actions/workflows/ci.yml/badge.svg)](https://github.com/deusbr/context-slim/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-339933?logo=node.js&logoColor=white)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

Universal, zero-dependency token-saving compressor (**CLI + Ultra-Lean `stdio` MCP Server + Portable `SKILL.md`**) designed for **Codex**, **Gemini CLI**, **Claude Code / Desktop**, **Cursor**, **Antigravity**, **VS Code**, **OpenBot**, and web AI chats (`--copy`).

Compresses files, project directories, JSON payloads, logs, CSVs, and Markdown **before** sending them to an LLM — cutting context bloat while preserving structural fidelity and enforcing `maxTokens` budgets.

---

## Why `context-slim`?

- **Built-in Zero-Dependency Engine (`standalone`):** Compresses code, JSON/JSONL, terminal logs, CSVs, Markdown, and directories anywhere Node.js `>= 18` runs.
- **Hybrid Acceleration (`auto` / `hybrid`):** Automatically leverages [`repomix`](https://github.com/yamadashy/repomix) (Tree-sitter AST compression for directories) and [`rtk`](https://github.com/rtk-ai/rtk) (`rtk json --keys-only`) when installed locally, with deterministic built-in fallbacks.
- **Zero MCP Schema Bloat:** Exposes only **3 compact MCP tools** (`slim_audit`, `slim_file`, `slim_text`) under ~300 schema tokens so the server saves tokens instead of adding overhead.
- **Ready for Web & Terminal Workflows:** Pipe from stdin (`--stdin`), copy straight to the system clipboard (`--copy`), or inspect savings first (`inspect`) before sending a single line to an AI model.

---

## Compression Strategies by Format

| Format | `balanced` (Default) | `aggressive` / Budgeted |
| :--- | :--- | :--- |
| **Code** (`.js`, `.ts`, `.py`, `.go`, `.rs`, etc.) | Strips `//` and `/* */` comments in C-style languages only; collapses redundant blank lines | Extracts structural exports, classes, functions & imports skeleton |
| **JSON / JSONL** | Compacts whitespace, replaces huge base64/data blobs, caps long arrays (`<= 3` items + count) | Tighter depth/array caps or delegates to `rtk json --keys-only` when available |
| **Logs & Stacktraces** | Strips ANSI codes, collapses consecutive repeats (`[repeated Nx]`), keeps errors/warnings ±2 context lines | Tighter head/tail + ±1 context around errors/warnings |
| **CSV / TSV** | Keeps header + sample head/tail rows with omitted row count | Compact head/tail preview |
| **Directories** | Uses `repomix --compress` (if available) or built-in recursive walker skipping `node_modules`/`.git`/binaries | Enforces `--max-tokens N` budget cleanly across the pack |

**Code safety rule:** when in doubt, text is kept. Comments are stripped only from C-style languages (JS/TS, Go, Rust, Java, Kotlin, C#, C/C++, Swift, PHP). In Python, Ruby, shell, PowerShell, SQL, YAML and TOML nothing is treated as a comment, because `//` and `/*` are real code there (floor division, URLs, globs). When the language is unknown (`text --format code`, `slim_text`), only comments that start a line are removed. The `aggressive` level is lossy by design (code skeleton), so read the original file before editing it.

**Known limitations:** comment removal is a lightweight heuristic, not a language parser, so check the original file before relying on compressed code. Known cases:

- **Can delete code:** a JavaScript regex right after `)` that contains `/*` (or right after `}/{` if a regex starts with `{`); JSX text containing `//`; `/*` inside a PHP `#` comment; `//` after a C# verbatim string ending in `\`; unlabeled shell input (unknown language) with a line starting with `/*`; or dividing by an identifier named `of` or `await` (`r = await / n`) before a string with `//` or `/*` on the same line.
- **`aggressive`:** files longer than 40 lines are reduced to a signature skeleton that drops bodies and indentation, including in Python.

> **PT-BR:** na dúvida, o texto é preservado. Comentários só são removidos em linguagens de sintaxe C; o nível `aggressive` perde conteúdo de propósito. A remoção usa regras simples, não um analisador da linguagem: há casos conhecidos (listados acima) que ainda apagam código.

---

## Quick Start

### 1. Audit & Compress via CLI

```bash
# Dry-run token audit before sending anything to an AI
node bin/context-slim.cjs inspect ./src

# Compress a file or directory and copy straight to clipboard for any AI chat
node bin/context-slim.cjs pack ./src --level balanced --max-tokens 2500 --copy

# Compress piped terminal logs or JSON from stdin
cat app.log | node bin/context-slim.cjs text --format log --copy

# Check detected hybrid engines (built-in + rtk / repomix)
node bin/context-slim.cjs engines
```

`--max-tokens N` caps the compressed content using Context Slim's built-in token
estimate. A value of `0` disables the cap. In a multi-path `pack`, the cap applies
to each path's content. Path headers, JSON metadata, and the final CLI newline
are outside the cap. The same content limit applies to MCP's `maxTokens` option.
When truncation is necessary, an ellipsis marks the omitted text and the result
may be a preview of structured input.

### 2. Install Across AI Clients (Codex, Gemini CLI, Claude, Cursor, Antigravity, VS Code)

```bash
node bin/context-slim.cjs install --client all
node bin/context-slim.cjs status
node bin/context-slim.cjs uninstall --client cursor
```

This atomically registers the ultra-lean `context-slim` MCP server (using `servers` for VS Code and `mcpServers` / TOML `[mcp_servers.context-slim]` elsewhere), refuses symlink targets, and copies `skill/SKILL.md` into supported local AI clients.

---

## Ultra-Lean MCP Tools (`bin/mcp-server.cjs`)

| Tool | Purpose | Required Input |
| :--- | :--- | :--- |
| `slim_audit` | Estimate token count & potential savings before reading | `path` |
| `slim_file` | Compress a file or directory (`light` / `balanced` / `aggressive`, `maxTokens`) | `path` |
| `slim_text` | Compress raw text, logs, JSON, or code snippets | `content` |

---

## Verification

```bash
npm run check
npm test
```

## License

[MIT](LICENSE) — Built by [Emerson Almeida (@deusbr)](https://github.com/deusbr).
