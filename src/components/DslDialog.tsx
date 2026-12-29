import { useEffect, useRef, type ReactNode } from 'react';

interface DialogProps {
  label: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

export function DslDialog({ label, className, onClose, children }: DialogProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const node = dialog.current!;
    const previous = document.activeElement;
    (node.querySelector<HTMLElement>('[data-initial-focus]') ?? node).focus();
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      } else if (event.key === 'Tab') {
        const focusable = node.querySelectorAll<HTMLElement>(
          'button:enabled, input:enabled, select:enabled, [tabindex="0"], [contenteditable="true"]');
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (document.activeElement === node || !node.contains(document.activeElement) ||
            document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    window.addEventListener('keydown', keydown, true);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  return <div className="dsl-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialog} className={`dsl-dialog ${className}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
      {children}
    </div>
  </div>;
}
