import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { BookRepositoryPort, MemoryRetrieverPort } from '@main/domain/ports';
import { auditBookConsistency } from '@main/domain/state/consistencyAuditor';
import type {
  LoreCategory,
  McpServerStatus
} from '@shared/types/domain';

export interface McpBookAccess {
  getBookId(): string | null;
  getRepo(bookId: string): BookRepositoryPort | null;
  getRetriever?(bookId: string): MemoryRetrieverPort | null;
  getVersion?(): string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const VALID_LORE_CATEGORIES = new Set<LoreCategory>([
  'faction',
  'location',
  'magic_tech',
  'item',
  'history',
  'rule'
]);

const MCP_TOOLS = [
  {
    name: 'search_codex',
    description: '只读检索当前书的角色卡与世界书词条。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '关键词' } },
      required: ['query']
    }
  },
  {
    name: 'get_character_snapshot',
    description: '只读查询指定角色在某章节之前的最新动态快照（防剧透）。',
    inputSchema: {
      type: 'object',
      properties: {
        characterName: { type: 'string' },
        beforeChapterIndex: { type: 'number' }
      },
      required: ['characterName', 'beforeChapterIndex']
    }
  },
  {
    name: 'list_foreshadowing_and_timeline',
    description: '只读列出当前书的伏笔台账与时间线事件。',
    inputSchema: {
      type: 'object',
      properties: {
        maxChapterIndex: { type: 'number' }
      }
    }
  },
  {
    name: 'run_consistency_audit',
    description: '执行 11 条零 Token 跨卷一致性体检（只读）。',
    inputSchema: {
      type: 'object',
      properties: { overdueChapterThreshold: { type: 'number' } }
    }
  },
  {
    name: 'submit_lore_proposal',
    description: '提交一条 pending 待审世界书词条提案（严禁直接写入已定稿正文）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        category: { type: 'string' },
        keys: { type: 'array', items: { type: 'string' } },
        content: { type: 'string' },
        sourceChapterIndex: { type: 'number' }
      },
      required: ['title', 'content']
    }
  },
  {
    name: 'submit_outline_proposal',
    description: '提交一条 pending 待审滚动细纲修改提案（需作者审批后才生效）。',
    inputSchema: {
      type: 'object',
      properties: {
        volumeId: { type: 'string' },
        rationale: { type: 'string' },
        startChapterIndex: { type: 'number' },
        endChapterIndex: { type: 'number' },
        items: { type: 'array', items: { type: 'object' } }
      },
      required: ['volumeId', 'rationale', 'startChapterIndex', 'endChapterIndex']
    }
  },
  {
    name: 'search_memory_rag',
    description: '只读检索历史正文/摘要/世界书记忆切片（强制带 maxChapterIndex 防剧透边界）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或语义查询' },
        maxChapterIndex: { type: 'number', description: '最大可见章号（含），严禁越界剧透' },
        topK: { type: 'number', description: '返回切片数（默认 5，最大 15）' }
      },
      required: ['query', 'maxChapterIndex']
    }
  },
  {
    name: 'get_chapter_excerpt',
    description: '只读获取指定章号的标题、摘要与正文片段（默认截断 2000 字，最大 4000 字）。',
    inputSchema: {
      type: 'object',
      properties: {
        chapterIndex: { type: 'number', description: '章号（>=1）' },
        maxChars: { type: 'number', description: '最大返回字符数（默认 2000，最大 4000）' },
        fromTail: { type: 'boolean', description: '是否从章尾截取' }
      },
      required: ['chapterIndex']
    }
  }
] as const;

function safeBearerMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const supplied = authHeader.slice(7).trim();
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body exceeds 1MB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.byteLength,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * Built-in local MCP Server (JSON-RPC 2.0 over HTTP POST /mcp).
 * Strictly binds to 127.0.0.1 and enforces an ephemeral CSPRNG Bearer token.
 * Exposes read-only Codex/audit queries plus pending-proposal submission only.
 */
export class LocalMcpServer {
  private server: Server | null = null;
  private port: number | null = null;
  private token: string | null = null;
  private requestCount = 0;
  private lastError: string | null = null;

  constructor(private readonly bookAccess: McpBookAccess) {}

  getStatus(): McpServerStatus {
    return {
      running: Boolean(this.server && this.port !== null),
      endpoint: this.port !== null ? `http://127.0.0.1:${this.port}/mcp` : null,
      token: this.token,
      requestCount: this.requestCount,
      tools: MCP_TOOLS.map((t) => t.name),
      lastError: this.lastError
    };
  }

  async start(preferredPort = 0): Promise<McpServerStatus> {
    if (this.server) {
      return this.getStatus();
    }
    this.token = randomBytes(24).toString('base64url');
    this.requestCount = 0;
    this.lastError = null;

    const server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(preferredPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const address = server.address();
    this.port = address && typeof address === 'object' ? address.port : preferredPort;
    this.server = server;
    return this.getStatus();
  }

  async stop(): Promise<McpServerStatus> {
    const srv = this.server;
    this.server = null;
    this.port = null;
    this.token = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    return this.getStatus();
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url === '/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'ai-novel-factory-mcp' });
      return;
    }
    if (req.url !== '/mcp' || req.method !== 'POST') {
      sendJson(res, 404, { error: 'Not Found' });
      return;
    }
    if (!this.token || !safeBearerMatch(req.headers.authorization, this.token)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid or missing Bearer token.' });
      return;
    }

    this.requestCount += 1;
    let rpc: JsonRpcRequest;
    try {
      const raw = await readJsonBody(req);
      rpc = JSON.parse(raw) as JsonRpcRequest;
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' }
      });
      return;
    }

    const id = rpc.id ?? null;
    try {
      if (rpc.method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: {
              name: 'ai-novel-factory-mcp',
              version: this.bookAccess.getVersion?.() || '0.9.0'
            },
            capabilities: { tools: {} }
          }
        });
        return;
      }
      if (rpc.method === 'tools/list') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
        return;
      }
      if (rpc.method === 'tools/call') {
        const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
        const args =
          rpc.params?.arguments && typeof rpc.params.arguments === 'object'
            ? (rpc.params.arguments as Record<string, unknown>)
            : {};
        const resultData = await this.invokeTool(name, args);
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }]
          }
        });
        return;
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${String(rpc.method)}` }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: msg }
      });
    }
  }

  private async invokeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const requestedBookId =
      typeof args.bookId === 'string' && args.bookId.trim() ? args.bookId.trim() : null;
    const bookId = requestedBookId ?? this.bookAccess.getBookId();
    if (!bookId) {
      throw new Error('No book is currently open in AI Novel Factory.');
    }
    const repo = this.bookAccess.getRepo(bookId);
    if (!repo) {
      throw new Error(`Book repository "${bookId}" is unavailable.`);
    }

    switch (name) {
      case 'search_codex': {
        const query = String(args.query ?? '').trim().toLowerCase();
        const chars = repo
          .listCharacters()
          .filter(
            (c) =>
              !query ||
              c.name.toLowerCase().includes(query) ||
              c.aliasesJson.toLowerCase().includes(query)
          )
          .slice(0, 20)
          .map((c) => ({ id: c.id, name: c.name, roleTier: c.roleTier, isActive: c.isActive }));
        const lore = repo
          .listLoreEntries()
          .filter(
            (l) =>
              !query ||
              l.title.toLowerCase().includes(query) ||
              l.content.toLowerCase().includes(query) ||
              l.keysJson.toLowerCase().includes(query)
          )
          .slice(0, 20)
          .map((l) => ({
            id: l.id,
            title: l.title,
            category: l.category,
            content: l.content.slice(0, 300),
            unlockedChapterIndex: l.unlockedChapterIndex
          }));
        return { bookId, characters: chars, loreEntries: lore };
      }

      case 'get_character_snapshot': {
        const charName = String(args.characterName ?? '').trim();
        const beforeChapter = Number(args.beforeChapterIndex ?? 0);
        const char = repo
          .listCharacters()
          .find((c) => c.name === charName || c.aliasesJson.includes(charName));
        if (!char) {
          throw new Error(`Character "${charName}" not found.`);
        }
        const snap = repo.getLatestSnapshotBeforeChapter(char.id, beforeChapter);
        return {
          character: { id: char.id, name: char.name, roleTier: char.roleTier },
          snapshot: snap
        };
      }

      case 'list_foreshadowing_and_timeline': {
        const maxCh =
          typeof args.maxChapterIndex === 'number' && Number.isFinite(args.maxChapterIndex)
            ? args.maxChapterIndex
            : undefined;
        return {
          foreshadowing: repo.listForeshadowing(),
          timelineEvents: repo.listTimelineEvents(maxCh)
        };
      }

      case 'run_consistency_audit': {
        const book = repo.getBook(bookId);
        const chapters = repo.listChaptersByBook(bookId);
        const characters = repo.listCharacters();
        const snapshots = characters.flatMap((c) => repo.listCharacterSnapshots(c.id));
        const chapterTexts: Record<string, string> = {};
        for (const ch of chapters) {
          if (!ch.activeVersionId) continue;
          const ver = repo.getChapterVersion(ch.activeVersionId);
          if (ver?.contentMd) chapterTexts[String(ch.chapterIndex)] = ver.contentMd;
        }
        return auditBookConsistency({
          volumes: repo.listVolumes(bookId),
          chapters,
          characters,
          snapshots,
          loreEntries: repo.listLoreEntries(),
          foreshadowing: repo.listForeshadowing(),
          uniqueItems: repo.listUniqueItems?.() ?? [],
          timelineEvents: repo.listTimelineEvents(),
          chapterTexts,
          povMode: book?.povMode,
          overdueChapterThreshold:
            typeof args.overdueChapterThreshold === 'number'
              ? args.overdueChapterThreshold
              : undefined
        });
      }

      case 'submit_lore_proposal': {
        const title = String(args.title ?? '').trim();
        const content = String(args.content ?? '').trim();
        if (!title || !content) {
          throw new Error('title and content are required.');
        }
        const rawCat = String(args.category ?? 'history');
        const category: LoreCategory = VALID_LORE_CATEGORIES.has(rawCat as LoreCategory)
          ? (rawCat as LoreCategory)
          : 'history';
        const keys = Array.isArray(args.keys)
          ? args.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
          : [title];
        const created = repo.upsertLoreCandidate({
          id: randomUUID(),
          kind: 'new',
          category,
          title,
          keysJson: JSON.stringify(keys),
          secondaryKeysJson: '[]',
          content,
          sourceChapterId: null,
          sourceChapterIndex:
            typeof args.sourceChapterIndex === 'number' ? Math.max(0, Math.floor(args.sourceChapterIndex)) : 0,
          status: 'pending',
          resolvedLoreId: null,
          reviewNote: 'Submitted via local MCP server'
        });
        return { ok: true, status: 'pending', candidateId: created.id };
      }

      case 'submit_outline_proposal': {
        const volumeId = String(args.volumeId ?? '').trim();
        const rationale = String(args.rationale ?? '').trim();
        const startChapterIndex = Math.max(1, Math.floor(Number(args.startChapterIndex ?? 1)));
        const endChapterIndex = Math.max(startChapterIndex, Math.floor(Number(args.endChapterIndex ?? startChapterIndex)));
        if (!volumeId || !rationale) {
          throw new Error('volumeId and rationale are required.');
        }
        const items = Array.isArray(args.items) ? args.items : [];
        const saved = repo.upsertReplanProposal({
          id: randomUUID(),
          volumeId,
          triggerChapterIndex: startChapterIndex,
          startChapterIndex,
          endChapterIndex,
          rationale: `[MCP] ${rationale}`,
          itemsJson: JSON.stringify(items),
          status: 'pending'
        });
        return { ok: true, status: 'pending', proposalId: saved.id };
      }

      case 'search_memory_rag': {
        const query = String(args.query ?? '').trim();
        const maxChapterRaw = Number(args.maxChapterIndex);
        if (!query || !Number.isFinite(maxChapterRaw) || maxChapterRaw < 1) {
          throw new Error('query and maxChapterIndex (>= 1) are required.');
        }
        const maxChapterIndex = Math.floor(maxChapterRaw);
        const topK = Math.max(1, Math.min(15, Math.floor(Number(args.topK ?? 5) || 5)));
        const retriever = this.bookAccess.getRetriever?.(bookId);
        if (retriever) {
          const result = await retriever.retrieve({
            queryText: query,
            currentChapterIndex: maxChapterIndex + 1,
            topK
          });
          return {
            bookId,
            mode: result.mode,
            maxChapterIndex,
            hits: result.hits.map((h) => ({
              chunkId: h.chunk.id,
              chapterIndex: h.chunk.chapterIndex,
              sourceType: h.chunk.sourceType,
              score: Number(h.score.toFixed(4)),
              reasons: h.reasons,
              excerpt: h.chunk.chunkText.slice(0, 600)
            }))
          };
        }
        const lower = query.toLowerCase();
        const chunks = repo
          .listMemoryChunks({ maxChapterIndex })
          .filter((c) => c.chunkText.toLowerCase().includes(lower))
          .slice(0, topK);
        return {
          bookId,
          mode: 'fts_fallback',
          maxChapterIndex,
          hits: chunks.map((c) => ({
            chunkId: c.id,
            chapterIndex: c.chapterIndex,
            sourceType: c.sourceType,
            score: 1,
            reasons: ['substring_fallback'],
            excerpt: c.chunkText.slice(0, 600)
          }))
        };
      }

      case 'get_chapter_excerpt': {
        const chapterIdx = Math.floor(Number(args.chapterIndex));
        if (!Number.isFinite(chapterIdx) || chapterIdx < 1) {
          throw new Error('chapterIndex (>= 1) is required.');
        }
        const chapter = repo.getChapterByIndex(chapterIdx);
        if (!chapter) {
          throw new Error(`Chapter ${chapterIdx} not found.`);
        }
        const maxChars = Math.max(100, Math.min(4000, Math.floor(Number(args.maxChars ?? 2000) || 2000)));
        const fromTail = Boolean(args.fromTail);
        const activeVer = chapter.activeVersionId
          ? repo.getChapterVersion(chapter.activeVersionId)
          : null;
        const fullText = activeVer?.contentMd ?? '';
        const chars = Array.from(fullText);
        const excerpt = fromTail
          ? chars.slice(-maxChars).join('')
          : chars.slice(0, maxChars).join('');
        return {
          bookId,
          chapterId: chapter.id,
          chapterIndex: chapter.chapterIndex,
          title: chapter.title,
          status: chapter.status,
          wordCount: chapter.wordCount,
          summaryShort: chapter.summaryShort,
          truncated: chars.length > maxChars,
          excerpt
        };
      }

      default:
        throw new Error(`Unknown MCP tool: "${name}"`);
    }
  }
}
