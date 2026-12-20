import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || String(error)
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Renderer ErrorBoundary caught error:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="flex h-screen w-screen items-center justify-center p-8"
          style={{ background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
        >
          <div className="nf-panel max-w-lg space-y-4 p-6">
            <h1 className="text-lg font-semibold" style={{ color: 'var(--status-danger)' }}>
              界面渲染遇到异常
            </h1>
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              本地 SQLite 数据未受影响，可尝试重新加载当前工作台。
            </p>
            <pre
              className="font-mono-data overflow-auto rounded p-3 text-xs"
              style={{ background: 'var(--bg-input)', color: 'var(--text-secondary)' }}
            >
              {this.state.message}
            </pre>
            <button
              type="button"
              className="nf-btn-primary px-4 py-2 text-sm"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              恢复工作台
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
