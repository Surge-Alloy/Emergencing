// @vitest-environment jsdom
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { PRESETS } from '../src/presets/presets';
import { defaultWorkspace, preferredDefaultBackend, WORKSPACE_KEY } from '../src/workspace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../src/components/ViewportCanvas', () => ({
  ViewportCanvas: () => createElement('div', { 'data-testid': 'mock-viewport' }),
}));
vi.mock('../src/components/CodeEditor', () => ({
  CodeEditor: ({ value }: { value: string }) => createElement('textarea', { readOnly: true, value }),
}));
vi.mock('../src/components/MetricsPanel', () => ({
  MetricsPanel: () => createElement('div', { 'data-testid': 'mock-metrics' }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  if ('gpu' in navigator) {
    Reflect.deleteProperty(navigator, 'gpu');
  }
});

describe('Entry defaults and preset ordering', () => {
  it('defaults computeBackend to webgpu when navigator.gpu is available and auto otherwise', () => {
    expect(preferredDefaultBackend()).toBe('auto');
    expect(defaultWorkspace().config.computeBackend).toBe('auto');

    Object.defineProperty(navigator, 'gpu', { value: { requestAdapter: vi.fn(() => Promise.resolve(null)) }, configurable: true });
    expect(preferredDefaultBackend()).toBe('webgpu');
    expect(defaultWorkspace().config.computeBackend).toBe('webgpu');
  });

  it('shows entry tip banner on load, places DSL presets above JS presets, and dismisses cleanly', async () => {
    Object.defineProperty(navigator, 'gpu', { value: { requestAdapter: vi.fn(() => Promise.resolve(null)) }, configurable: true });
    const seed = defaultWorkspace();
    seed.config.count = 4;
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify(seed));

    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(() => root.render(createElement(App)));
      const banner = host.querySelector('.entry-tip-banner');
      expect(banner?.textContent).toContain('推荐优先使用DSL规则群及webGPU哦');

      const backendSelect = host.querySelector<HTMLSelectElement>('select[aria-label="计算后端"]')!;
      expect(backendSelect.value).toBe('webgpu');

      const options = [...host.querySelectorAll<HTMLOptionElement>('select[aria-label="预设方案"] option')];
      expect(options).toHaveLength(PRESETS.length);
      const dslCount = PRESETS.filter(p => p.rules.every(r => r.language === 'dsl')).length;
      expect(dslCount).toBeGreaterThan(0);
      for (let i = 0; i < dslCount; i++) {
        expect(options[i].textContent).toContain('[DSL]');
      }
      for (let i = dslCount; i < options.length; i++) {
        expect(options[i].textContent).not.toContain('[DSL]');
      }

      const dismiss = banner!.querySelector('button')!;
      await act(() => dismiss.click());
      expect(host.querySelector('.entry-tip-banner')).toBeNull();
      expect(sessionStorage.getItem('emergencing:entry-tip-dismissed')).toBe('1');
    } finally {
      await act(() => root.unmount());
      host.remove();
    }
  });
});
