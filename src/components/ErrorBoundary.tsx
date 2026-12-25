import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

function summarizeError(error: Error): string {
  const raw = `${error.name ? `${error.name}: ` : ''}${error.message || 'เกิดข้อผิดพลาดไม่ทราบสาเหตุ'}`.trim();
  return raw.length > 260 ? `${raw.slice(0, 257)}...` : raw;
}

function isChunkLoadError(error: Error): boolean {
  const text = `${error.name} ${error.message}`;
  return /Importing a module script failed|Failed to fetch dynamically imported module|Loading chunk|ChunkLoadError/i.test(
    text,
  );
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary] Uncaught render error:', error, info.componentStack);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleRetry = () => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const chunkFailure = isChunkLoadError(error);

    return (
      <div
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'grid',
          placeItems: 'center',
          padding: '24px 16px',
          background:
            'radial-gradient(ellipse 90% 60% at 50% -10%, rgba(28, 74, 156, 0.22), transparent 62%), #04070f',
          color: '#f5f8ff',
          fontFamily:
            '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Sukhumvit Set", "Thonburi", sans-serif',
        }}
      >
        <section
          style={{
            width: 'min(480px, 100%)',
            padding: '26px 24px',
            borderRadius: '28px',
            background:
              'linear-gradient(154deg, rgba(226, 240, 255, 0.13), rgba(92, 128, 186, 0.055) 52%, rgba(164, 198, 255, 0.04)), rgba(11, 18, 34, 0.92)',
            boxShadow:
              'inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 1px 0 0 rgba(255, 255, 255, 0.09), inset 0 -1px 0 rgba(0, 0, 0, 0.45), inset 0 0 0 1px rgba(206, 228, 255, 0.14), 0 28px 64px -18px rgba(0, 0, 0, 0.82)',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
          }}
        >
          <h1
            style={{
              margin: 0,
              fontSize: '19px',
              fontWeight: 650,
              lineHeight: 1.4,
              color: '#ffffff',
            }}
          >
            {chunkFailure
              ? 'มีการอัปเดตหน้าเว็บเวอร์ชันใหม่'
              : 'เกิดข้อผิดพลาดในการแสดงผลหน้าเว็บ'}
          </h1>

          <p
            style={{
              margin: 0,
              fontSize: '14px',
              lineHeight: 1.62,
              color: '#b4c4dd',
            }}
          >
            {chunkFailure
              ? 'ไฟล์หน้าเว็บในแท็บนี้ล้าสมัยหรือไม่สามารถโหลดโมดูลเพิ่มเติมได้ กดรีโหลดเพื่อใช้งานต่ออย่างปลอดภัย (ข้อมูลในคลังและงานที่เซฟไว้ยังคงอยู่)'
              : 'แอปหยุดแสดงผลเพื่อป้องกันหน้าจอมืดค้าง กดรีโหลดหน้าเว็บเพื่อกลับมาใช้งานต่อได้ทันที'}
          </p>

          <pre
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: '14px',
              background: 'rgba(228, 68, 92, 0.14)',
              boxShadow: 'inset 0 0 0 1px rgba(255, 148, 166, 0.28)',
              color: '#ffc6d0',
              fontSize: '12.5px',
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            }}
          >
            {summarizeError(error)}
          </pre>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '10px',
              marginTop: '4px',
            }}
          >
            <button
              type="button"
              onClick={this.handleReload}
              style={{
                flex: '1 1 160px',
                minHeight: '46px',
                padding: '10px 18px',
                borderRadius: '9999px',
                border: 0,
                cursor: 'pointer',
                color: '#ffffff',
                fontSize: '15px',
                fontWeight: 630,
                background:
                  'linear-gradient(172deg, #42b4ff 0%, #1488ff 46%, #0064e6 100%)',
                boxShadow:
                  'inset 0 1px 0 rgba(218, 246, 255, 0.72), 0 10px 26px -8px rgba(0, 122, 255, 0.65)',
              }}
            >
              รีโหลดหน้าเว็บ
            </button>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                minHeight: '46px',
                padding: '10px 18px',
                borderRadius: '9999px',
                border: 0,
                cursor: 'pointer',
                color: '#eef5ff',
                fontSize: '14px',
                fontWeight: 560,
                background: 'rgba(148, 182, 232, 0.14)',
                boxShadow:
                  'inset 0 1px 0 rgba(255, 255, 255, 0.22), inset 0 0 0 1px rgba(206, 228, 255, 0.15)',
              }}
            >
              ลองอีกครั้ง
            </button>
          </div>
        </section>
      </div>
    );
  }
}

export default ErrorBoundary;
