import { useEffect, useState } from 'react';
import { Copy, Plug, Power, ShieldCheck } from 'lucide-react';
import type { McpServerStatus } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { getApi } from '@renderer/lib/ipc';

export function McpServerPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const [status, setStatus] = useState<McpServerStatus | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const loadStatus = async () => {
    try {
      const next = await getApi().getMcpServerStatus();
      setStatus(next);
    } catch {
      // ignore if unavailable
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const handleToggle = async () => {
    setIsBusy(true);
    try {
      const next = status?.running
        ? await getApi().stopMcpServer()
        : await getApi().startMcpServer();
      setStatus(next);
      pushToast(
        'ok',
        next.running
          ? `本地 MCP Server 已启动：${next.endpoint}`
          : '本地 MCP Server 已停止'
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      pushToast('ok', `已复制${label}`);
    } catch {
      pushToast('warn', `无法复制${label}`);
    }
  };

  return (
    <section
      className="space-y-3 rounded-lg border p-4"
      style={{
        borderColor: 'var(--border-subtle)',
        backgroundColor: 'var(--bg-elevated)'
      }}
      data-testid="mcp-server-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Plug size={15} style={{ color: 'var(--accent-primary)' }} />
          <h3 className="text-sm font-semibold">内置 MCP Server（本地受控）</h3>
          <Badge tone={status?.running ? 'ok' : 'neutral'} dot>
            {status?.running ? '运行中' : '未启动'}
          </Badge>
          <Badge tone="neutral">
            <ShieldCheck size={10.5} className="mr-1 inline" />
            只读 + 待审提案
          </Badge>
        </div>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handleToggle()}
          data-testid="mcp-server-toggle-btn"
          className={
            status?.running
              ? 'nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs'
              : 'nf-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs'
          }
        >
          <Power size={12.5} />
          {status?.running ? '停止 MCP Server' : '启动 MCP Server'}
        </button>
      </div>

      <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
        仅监听 <code className="font-mono-data">127.0.0.1</code> 并强制 Bearer Token 鉴权，供 Antigravity / Claude Code 等外部工具检索 Codex、查看防剧透快照、运行一致性体检及提交 pending 词条/细纲提案（严禁直改已定稿正文）。
      </p>

      {status?.running && status.endpoint && (
        <div
          className="grid grid-cols-1 gap-2 rounded-md border p-3 text-xs sm:grid-cols-2"
          style={{
            borderColor: 'var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)'
          }}
        >
          <div className="space-y-1">
            <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              Endpoint（请求数：{status.requestCount}）
            </div>
            <div className="flex items-center gap-1.5">
              <code className="font-mono-data truncate text-[11px]">{status.endpoint}</code>
              <button
                type="button"
                onClick={() => void copyText(status.endpoint!, '端点地址')}
                className="nf-btn-ghost p-1"
                title="复制端点"
              >
                <Copy size={11.5} />
              </button>
            </div>
          </div>
          {status.token && (
            <div className="space-y-1">
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                会话 Bearer Token（内存态，重启即失效）
              </div>
              <div className="flex items-center gap-1.5">
                <code className="font-mono-data truncate text-[11px]">
                  {status.token.slice(0, 6)}••••••{status.token.slice(-4)}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText(status.token!, 'Bearer Token')}
                  className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
                >
                  <Copy size={11} />
                  复制
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {status && status.tools.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {status.tools.map((name) => (
            <span
              key={name}
              className="font-mono-data rounded border px-1.5 py-0.5 text-[10px]"
              style={{
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-secondary)'
              }}
            >
              {name}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
