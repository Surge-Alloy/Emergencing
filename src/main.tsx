import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { ErrorBoundary, installWindowFaultHandlers, sanitizeFaultText } from './components/ErrorBoundary';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing root mount');
installWindowFaultHandlers(root);
try {
  createRoot(root).render(<StrictMode><ErrorBoundary label="ROOT"><App /></ErrorBoundary></StrictMode>);
} catch (error) {
  const panel = root.ownerDocument.createElement('pre');
  panel.className = 'runtime-fault';
  panel.setAttribute('role', 'alert');
  panel.textContent = `[RUNTIME FAULT // BOOT]\n${sanitizeFaultText(error)}${error instanceof Error && error.stack ? `\n${sanitizeFaultText(error.stack)}` : ''}`;
  root.replaceChildren(panel);
}
