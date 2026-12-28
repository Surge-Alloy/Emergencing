import { describe, expect, it } from 'vitest';
import { assessDevicePerformance } from '../src/components/DevicePerformanceGuard';

describe('DevicePerformanceGuard assessment', () => {
  it('passes capable desktop hardware without warning', () => {
    const result = assessDevicePerformance({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/134.0',
      innerWidth: 1440,
      coarsePointer: false,
      hardwareConcurrency: 12,
      deviceMemory: 8,
      hasWebGpu: true,
      webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11)',
      hasWebgl: true,
    });
    expect(result.lowPerformance).toBe(false);
    expect(result.reasons).toEqual([]);
  });

  it('warns on mobile or software-rendered or low-spec devices', () => {
    const mobile = assessDevicePerformance({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148',
      innerWidth: 390,
      coarsePointer: true,
      hardwareConcurrency: 6,
      hasWebGpu: false,
      webglRenderer: 'Apple GPU',
      hasWebgl: true,
    });
    expect(mobile.lowPerformance).toBe(true);
    expect(mobile.reasons.length).toBeGreaterThan(0);

    const sw = assessDevicePerformance({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/134.0',
      innerWidth: 1280,
      coarsePointer: false,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      hasWebGpu: false,
      webglRenderer: 'Google SwiftShader',
      hasWebgl: true,
    });
    expect(sw.lowPerformance).toBe(true);
  });
});
