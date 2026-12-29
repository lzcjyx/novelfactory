#!/usr/bin/env node
/**
 * Zero-dependency Stdio <-> Localhost HTTP bridge for AI Novel Factory's built-in MCP Server.
 * Usage:
 *   NF_MCP_URL="http://127.0.0.1:<port>/mcp" NF_MCP_TOKEN="<token>" node scripts/mcp-stdio-bridge.mjs
 */
import readline from 'node:readline';

const endpoint = process.env.NF_MCP_URL || '';
const token = process.env.NF_MCP_TOKEN || '';

if (!endpoint || !token) {
  process.stderr.write(
    'Missing NF_MCP_URL or NF_MCP_TOKEN. Start MCP Server in AI Novel Factory -> Factory panel first.\n'
  );
  process.exit(1);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

async function forwardLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } })}\n`
    );
    return;
  }
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(parsed)
    });
    const text = await res.text();
    process.stdout.write(`${text.trim()}\n`);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id ?? null,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
      })}\n`
    );
  }
}

rl.on('line', (line) => {
  void forwardLine(line);
});
