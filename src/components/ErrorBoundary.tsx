import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

const UNKNOWN_FAULT = 'UNKNOWN RUNTIME EXCEPTION';

export function sanitizeFaultText(input: unknown): string {
  let text: string;
  try { text = String(input); }
  catch { text = UNKNOWN_FAULT; }
  return text.replace(/[\u00B7\u2022\u2219\u30FB\u2027]/gu, '/')
    .replace(/\u3002/gu, '').replace(/\.+(?=\s*$)/gm, '');
}

export class ErrorBoundary extends Component<{ label: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(sanitizeFaultText(error) || UNKNOWN_FAULT) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[RUNTIME FAULT // ${sanitizeFaultText(this.props.label)}]`,
      sanitizeFaultText(error), sanitizeFaultText(info.componentStack ?? ''));
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const name = sanitizeFaultText(error.name).trim();
    const message = sanitizeFaultText(error.message).trim() || UNKNOWN_FAULT;
    const summary = name ? `${name}: ${message}` : message;
    const stack = error.stack ? sanitizeFaultText(error.stack).split(/\r?\n/).slice(0, 12).join('\n') : '';
    return <section className="runtime-fault" role="alert" aria-label={`Runtime fault ${this.props.label}`}>
      <h2>[RUNTIME FAULT // {this.props.label}]</h2>
      <p>{summary}</p>
      {stack && <pre>{stack}</pre>}
      <button type="button" onClick={() => this.setState({ error: null })}>[RETRY COMPONENT]</button>
    </section>;
  }
}

export function installWindowFaultHandlers(
  root: HTMLElement, targetWindow: Pick<Window, 'addEventListener'> = window,
): () => void {
  const target = targetWindow as Pick<Window, 'addEventListener'> & Partial<Pick<Window, 'removeEventListener'>>;
  let active = true;
  const showFault = (reason: unknown) => {
    if (!active || (root.childElementCount !== 0 && root.textContent?.trim())) return;
    const panel = root.ownerDocument.createElement('pre');
    panel.className = 'runtime-fault';
    panel.setAttribute('role', 'alert');
    const stack = reason instanceof Error ? reason.stack : undefined;
    panel.textContent = `[RUNTIME FAULT // WINDOW]\n${sanitizeFaultText(reason) || UNKNOWN_FAULT}${stack ? `\n${sanitizeFaultText(stack)}` : ''}`;
    root.replaceChildren(panel);
  };
  const onError = (event: ErrorEvent) => showFault(event.error ?? event.message);
  const onRejection = (event: PromiseRejectionEvent) => showFault(event.reason);
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    active = false;
    target.removeEventListener?.('error', onError);
    target.removeEventListener?.('unhandledrejection', onRejection);
  };
}
