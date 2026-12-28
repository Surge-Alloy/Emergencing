export interface DeviceProbeInput {
  userAgent: string;
  innerWidth: number;
  coarsePointer: boolean;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  hasWebGpu: boolean;
  webglRenderer: string | null;
  hasWebgl: boolean;
}

export interface DevicePerformanceAssessment {
  lowPerformance: boolean;
  reasons: string[];
}

export const PERF_TRUST_STORAGE_KEY = 'emergencing:perf-trusted';
export const HOME_PROJECTS_URL = 'https://xn--mjrp95en9e.vip/projects';

const MOBILE_UA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;
const SOFTWARE_GPU = /SwiftShader|llvmpipe|Software|Microsoft Basic Render Driver|WARP/i;

export function assessDevicePerformance(probe: DeviceProbeInput): DevicePerformanceAssessment {
  if (/jsdom/i.test(probe.userAgent)) return { lowPerformance: false, reasons: [] };

  const reasons: string[] = [];
  const isMobileOrNarrow = MOBILE_UA.test(probe.userAgent) || probe.coarsePointer || probe.innerWidth < 900;
  const lowCores = typeof probe.hardwareConcurrency === 'number' && probe.hardwareConcurrency > 0 && probe.hardwareConcurrency <= 4;
  const veryLowCores = typeof probe.hardwareConcurrency === 'number' && probe.hardwareConcurrency > 0 && probe.hardwareConcurrency <= 2;
  const lowMemory = typeof probe.deviceMemory === 'number' && probe.deviceMemory > 0 && probe.deviceMemory <= 4;
  const veryLowMemory = typeof probe.deviceMemory === 'number' && probe.deviceMemory > 0 && probe.deviceMemory <= 2;
  const softwareGpu = !probe.hasWebgl || (probe.webglRenderer !== null && SOFTWARE_GPU.test(probe.webglRenderer));

  if (isMobileOrNarrow) reasons.push('检测到移动端或窄屏视口 / 推荐桌面端宽屏体验');
  if (softwareGpu) reasons.push('未检测到硬件 GPU 加速或正在使用软件渲染 / 3D 粒子可能严重掉帧');
  if (lowCores) reasons.push(`逻辑处理器核心偏少 (${probe.hardwareConcurrency} 核)`);
  if (lowMemory) reasons.push(`设备可用内存偏低 (约 ${probe.deviceMemory} GB)`);
  if (!probe.hasWebGpu && (lowCores || lowMemory || isMobileOrNarrow)) {
    reasons.push('当前浏览器未开启 WebGPU 计算后端 / 将回退至 CPU 线程');
  }

  const lowPerformance = softwareGpu || isMobileOrNarrow || veryLowCores || veryLowMemory ||
    ((lowCores || lowMemory) && !probe.hasWebGpu);
  return { lowPerformance, reasons };
}

function detectWebglInfo(): { hasWebgl: boolean; renderer: string | null } {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!gl) return { hasWebgl: false, renderer: null };
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debugExt ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) ?? '') : null;
    return { hasWebgl: true, renderer: renderer || null };
  } catch {
    return { hasWebgl: false, renderer: null };
  }
}

export function probeCurrentDevice(): DevicePerformanceAssessment {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { lowPerformance: false, reasons: [] };
  }
  const ua = navigator.userAgent ?? '';
  if (/jsdom/i.test(ua)) return { lowPerformance: false, reasons: [] };
  try {
    if (sessionStorage.getItem(PERF_TRUST_STORAGE_KEY) === '1') {
      return { lowPerformance: false, reasons: [] };
    }
  } catch { /* ignore storage restrictions */ }

  const coarsePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const nav = navigator as Navigator & { deviceMemory?: number; gpu?: unknown };
  const webgl = detectWebglInfo();
  return assessDevicePerformance({
    userAgent: ua,
    innerWidth: window.innerWidth,
    coarsePointer,
    hardwareConcurrency: nav.hardwareConcurrency,
    deviceMemory: nav.deviceMemory,
    hasWebGpu: Boolean(nav.gpu),
    webglRenderer: webgl.renderer,
    hasWebgl: webgl.hasWebgl,
  });
}

export interface DevicePerformanceGuardProps {
  reasons: string[];
  onTrust: () => void;
  onExit: () => void;
}

export function DevicePerformanceGuard({ reasons, onTrust, onExit }: DevicePerformanceGuardProps) {
  return <div className="perf-guard-overlay" role="dialog" aria-modal="true" aria-labelledby="perf-guard-title">
    <div className="perf-guard-dialog">
      <div className="perf-guard-kicker">[PERFORMANCE CHECK] 设备性能提示</div>
      <h2 id="perf-guard-title">您当前设备性能可能不足</h2>
      <p className="perf-guard-desc">涌现分析器会实时计算并渲染大量 2D / 3D 粒子，当前环境可能出现卡顿或发热</p>
      {reasons.length > 0 && <ul className="perf-guard-reasons">
        {reasons.map(reason => <li key={reason}>{reason}</li>)}
      </ul>}
      <div className="perf-guard-actions">
        <button type="button" className="danger" onClick={onExit}>[退出]</button>
        <button type="button" className="primary" onClick={onTrust}>[我完全信任我的设备!]</button>
      </div>
    </div>
  </div>;
}
