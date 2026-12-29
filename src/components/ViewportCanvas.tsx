import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MAX_PARTICLES, type Dimension, type FrameSnapshot, type RenderStyle, type WorldBounds } from '../engine/types';
import { findParticlesInScreenRect } from '../worker/simClient';
import type { WebGpuAccelerator } from '../engine/webgpuEngine';
import { WebGpuCanvasRenderer } from '../engine/webgpuRenderer';

export interface ViewportCanvasProps {
  snapshot: FrameSnapshot | null;
  renderStyle?: RenderStyle;
  dim: Dimension;
  bounds: WorldBounds;
  onBoxSelect: (ids: number[], additive: boolean) => void;
  onClearSelection?: () => void;
  accelerator?: WebGpuAccelerator | null;
  onBoxSelectRect?: (rect: { minX: number; minY: number; maxX: number; maxY: number },
    project: (x: number, y: number, z: number) => { sx: number; sy: number; visible: boolean }, additive: boolean) => Promise<number[]>;
}

const overlayStyle: CSSProperties = {
  position: 'absolute', zIndex: 1, font: '11px monospace', color: '#94a3b8',
};

function createGlowMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        vec3 center = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
        float s = length(instanceMatrix[0].xyz);
        vec4 mvCenter = viewMatrix * vec4(center, 1.0);
        mvCenter.xy += position.xy * s;
        gl_Position = projectionMatrix * mvCenter;
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(1.0);
        #endif
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        float r = length(vUv - vec2(0.5)) * 2.0;
        if (r > 1.0) discard;
        float core = exp(-r * r * 11.0);
        float halo = pow(1.0 - r, 2.3) * 0.52;
        vec3 col = vColor * (halo + core * 1.35) + vec3(core * 0.42);
        gl_FragColor = vec4(col, clamp(core + halo, 0.0, 1.0));
      }
    `,
  });
}

export function writeInstancePositions(matrixArray: Float32Array, positions: Float32Array, count: number, dim: Dimension, scales?: Float32Array): number {
  const activeCount = Math.min(Math.max(0, Math.floor(count)), Math.floor(matrixArray.length / 16), Math.floor(positions.length / 3));
  for (let id = 0; id < activeCount; id++) {
    const offset = id * 16, p = id * 3;
    const scale = scales ? scales[id] : 1;
    matrixArray[offset] = scale;
    matrixArray[offset + 1] = 0;
    matrixArray[offset + 2] = 0;
    matrixArray[offset + 3] = 0;
    matrixArray[offset + 4] = 0;
    matrixArray[offset + 5] = scale;
    matrixArray[offset + 6] = 0;
    matrixArray[offset + 7] = 0;
    matrixArray[offset + 8] = 0;
    matrixArray[offset + 9] = 0;
    matrixArray[offset + 10] = scale;
    matrixArray[offset + 11] = 0;
    matrixArray[offset + 12] = positions[p];
    matrixArray[offset + 13] = positions[p + 1];
    matrixArray[offset + 14] = dim === 2 ? 0 : positions[p + 2];
    matrixArray[offset + 15] = 1;
  }
  return activeCount;
}

export function ViewportCanvas({ snapshot, renderStyle = 'glow', dim, bounds, onBoxSelect, onClearSelection, accelerator, onBoxSelectRect }: ViewportCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const marqueeRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ snapshot, onBoxSelect, onClearSelection, onBoxSelectRect });
  latest.current = { snapshot, onBoxSelect, onClearSelection, onBoxSelectRect };
  const resetCameraRef = useRef<() => void>(() => {});
  const [error, setError] = useState<string | null>(null);
  const { halfW, halfH, halfD } = bounds;

  useEffect(() => {
    const container = containerRef.current;
    const marquee = marqueeRef.current;
    if (!container || !marquee) return;
    let renderer: THREE.WebGLRenderer;
    setError(null);
    if (accelerator) {
      try {
        const canvas = document.createElement('canvas');
        Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', touchAction: 'none' });
        container.prepend(canvas);
        const nativeRenderer = new WebGpuCanvasRenderer(canvas, accelerator, dim, renderStyle, bounds);
        const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10000);
        const perspective = new THREE.PerspectiveCamera(48, 1, 0.1, 10000);
        const camera = dim === 2 ? orthographic : perspective;
        camera.up.set(0, 1, 0);
        const controls = dim === 3 ? new OrbitControls(perspective, canvas) : null;
        if (controls) { controls.enableDamping = true; controls.dampingFactor = 0.08; }
        let width = 1, height = 1, panX = 0, panY = 0, shiftHeld = false;
        const updateOrtho = (): void => { const aspect = width / height; const viewH = Math.max(halfH * 2, halfW * 2 / aspect) * 1.12; orthographic.left = -viewH * aspect / 2; orthographic.right = viewH * aspect / 2; orthographic.top = viewH / 2; orthographic.bottom = -viewH / 2; orthographic.position.set(panX, panY, 1000); orthographic.lookAt(panX, panY, 0); orthographic.updateProjectionMatrix(); };
        const fitCamera = (): void => {
          const radius = Math.hypot(halfW, halfH, halfD);
          if (dim === 2) { panX = 0; panY = 0; orthographic.zoom = 1; updateOrtho(); }
          else { if (controls) { controls.enableDamping = false; controls.update(); controls.enableDamping = true; } const vertical = THREE.MathUtils.degToRad(perspective.fov) / 2; const angle = Math.min(vertical, Math.atan(Math.tan(vertical) * width / height)); const distance = radius / Math.sin(angle) * 1.12; perspective.position.set(0.8, 0.6, 1).normalize().multiplyScalar(distance); perspective.near = Math.max(0.1, distance / 1000); perspective.far = distance * 8 + radius * 2; perspective.lookAt(0, 0, 0); perspective.updateProjectionMatrix(); controls?.target.set(0, 0, 0); if (controls) { controls.minDistance = Math.max(5, radius * 0.05); controls.maxDistance = distance * 6; controls.update(); } }
          camera.updateMatrixWorld();
        };
        resetCameraRef.current = fitCamera;
        let nativeFrame = 0, nativeFallbackTimer: ReturnType<typeof setTimeout> | undefined, lastDrawAt = 0, activeNative = true;
        const resizeNative = (): void => {
          const rect = container.getBoundingClientRect();
          width = Math.max(1, rect.width); height = Math.max(1, rect.height);
          nativeRenderer.resize(rect.width, rect.height, Math.min(window.devicePixelRatio || 1, 2));
          perspective.aspect = width / height; perspective.updateProjectionMatrix(); updateOrtho(); camera.updateMatrixWorld();
        };
        resizeNative();
        fitCamera();
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resizeNative) : null;
        observer?.observe(container);
        const drawNative = (): void => {
          if (!activeNative) return;
          controls?.update(); camera.updateMatrixWorld();
          nativeRenderer.setCamera({ viewMatrix: new Float32Array(camera.matrixWorldInverse.elements), projectionMatrix: new Float32Array(camera.projectionMatrix.elements), dim, renderStyle });
          nativeRenderer.render(latest.current.snapshot?.count ?? 0);
          lastDrawAt = performance.now();
          scheduleDraw();
        };
        const scheduleDraw = (): void => {
          if (!activeNative) return;
          if (nativeFrame) cancelAnimationFrame(nativeFrame);
          if (nativeFallbackTimer !== undefined) clearTimeout(nativeFallbackTimer);
          nativeFrame = requestAnimationFrame(drawNative);
          nativeFallbackTimer = setTimeout(() => {
            nativeFallbackTimer = undefined;
            if (activeNative) drawNative();
          }, 24);
        };
        let drag: { x: number; y: number; lastX: number; lastY: number; select: boolean } | null = null;
        const point = (event: PointerEvent) => { const rect = canvas.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; };
        const down = (event: PointerEvent): void => { if (event.button !== 0) return; shiftHeld = event.shiftKey; if (shiftHeld || dim === 2) { const p = point(event); drag = { ...p, lastX: p.x, lastY: p.y, select: shiftHeld }; if (controls) controls.enabled = false; canvas.setPointerCapture(event.pointerId); event.preventDefault(); if (shiftHeld) marquee.style.display = 'block'; } };
        const move = (event: PointerEvent): void => { if (!drag) return; const p = point(event); if (drag.select) Object.assign(marquee.style, { left: `${Math.min(drag.x, p.x)}px`, top: `${Math.min(drag.y, p.y)}px`, width: `${Math.abs(p.x - drag.x)}px`, height: `${Math.abs(p.y - drag.y)}px` }); else { panX -= (p.x-drag.lastX)*(orthographic.right-orthographic.left)/width/orthographic.zoom; panY += (p.y-drag.lastY)*(orthographic.top-orthographic.bottom)/height/orthographic.zoom; updateOrtho(); } drag.lastX=p.x;drag.lastY=p.y; };
        const up = (event: PointerEvent): void => { if (!drag) return; const start = drag; const end = point(event); drag = null; marquee.style.display = 'none'; if (controls) controls.enabled = !shiftHeld; if (!start.select) return; const project = (x: number, y: number, z: number) => { const v3 = new THREE.Vector3(x,y,z); const view = v3.clone().applyMatrix4(camera.matrixWorldInverse); const v = v3.project(camera); return { sx: (v.x+1)*width/2, sy: (1-v.y)*height/2, visible: view.z < 0 && v.z >= -1 && v.z <= 1 }; }; void latest.current.onBoxSelectRect?.({ minX:start.x,minY:start.y,maxX:end.x,maxY:end.y }, project, event.ctrlKey || event.metaKey); };
        const wheel = (event: WheelEvent): void => { if (dim !== 2) return; event.preventDefault(); orthographic.zoom = THREE.MathUtils.clamp(orthographic.zoom*Math.exp(-event.deltaY*0.001),0.25,6); orthographic.updateProjectionMatrix(); };
        const keyDown = (event: KeyboardEvent): void => { if(event.key==='Shift'){shiftHeld=true;if(controls)controls.enabled=false;} if(event.key==='Escape')latest.current.onClearSelection?.(); };
        const keyUp = (event: KeyboardEvent): void => { if(event.key==='Shift'){shiftHeld=false;if(controls)controls.enabled=!drag;} };
        canvas.addEventListener('pointerdown', down, true); canvas.addEventListener('pointermove', move, true); canvas.addEventListener('pointerup', up, true); canvas.addEventListener('wheel',wheel,{passive:false}); canvas.addEventListener('dblclick',fitCamera); window.addEventListener('keydown',keyDown);window.addEventListener('keyup',keyUp);
        void nativeRenderer.ready.then(() => { scheduleDraw(); }).catch(err => { if (activeNative) { const detail = (err instanceof Error ? err.message : String(err)).replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').replace(/\.+$/g, '').slice(0, 120); setError('[WebGPU 渲染异常] ' + (detail || '画面更新已中止')); } });
        return () => { activeNative = false; cancelAnimationFrame(nativeFrame); if (nativeFallbackTimer !== undefined) clearTimeout(nativeFallbackTimer); observer?.disconnect(); controls?.dispose(); canvas.removeEventListener('pointerdown', down, true); canvas.removeEventListener('pointermove', move, true); canvas.removeEventListener('pointerup', up, true);canvas.removeEventListener('wheel',wheel);canvas.removeEventListener('dblclick',fitCamera);window.removeEventListener('keydown',keyDown);window.removeEventListener('keyup',keyUp); nativeRenderer.dispose(); canvas.remove(); };
      } catch (err) { const detail = (err instanceof Error ? err.message : String(err)).replace(/[\u00b7\u2022\u2219\u30fb\u2027\u3002]/g, '/').replace(/\.+$/g, '').slice(0, 120); setError('[WebGPU 渲染异常] ' + (detail || '画面更新已中止')); return; }
    }
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    } catch {
      try { renderer = new THREE.WebGLRenderer({ antialias: false }); }
      catch {
        setError('[WebGL 不可用] 请检查浏览器硬件加速设置');
        return;
      }
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor('#070b12');
    const canvas = renderer.domElement;
    Object.assign(canvas.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', touchAction: 'none' });
    container.prepend(canvas);
    const scene = new THREE.Scene();
    const orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10000);
    const perspective = new THREE.PerspectiveCamera(48, 1, 0.1, 10000);
    const camera = dim === 2 ? orthographic : perspective;
    camera.up.set(0, 1, 0);
    const controls = dim === 3 ? new OrbitControls(perspective, canvas) : null;
    if (controls) { controls.enableDamping = true; controls.dampingFactor = 0.08; }
    let width = 1, height = 1, panX = 0, panY = 0;
    let shiftHeld = false;

    function updateOrtho(): void {
      const aspect = width / height;
      const viewH = Math.max(halfH * 2, halfW * 2 / aspect) * 1.12;
      orthographic.left = -viewH * aspect / 2; orthographic.right = viewH * aspect / 2;
      orthographic.top = viewH / 2; orthographic.bottom = -viewH / 2;
      orthographic.position.set(panX, panY, 1000);
      orthographic.lookAt(panX, panY, 0);
      orthographic.updateProjectionMatrix(); orthographic.updateMatrixWorld();
    }
    function fitCamera(): void {
      if (dim === 2) { panX = 0; panY = 0; orthographic.zoom = 1; updateOrtho(); }
      else {
        // Flush residual orbit damping before assigning a fresh camera pose.
        if (controls) {
          controls.enableDamping = false; controls.update(); controls.enableDamping = true;
        }
        // Fit the bounding sphere in the narrower horizontal/vertical field.
        const radius = Math.hypot(halfW, halfH, halfD);
        const vertical = THREE.MathUtils.degToRad(perspective.fov) / 2;
        const angle = Math.min(vertical, Math.atan(Math.tan(vertical) * width / height));
        const distance = radius / Math.sin(angle) * 1.12;
        perspective.position.set(0.8, 0.6, 1).normalize().multiplyScalar(distance);
        perspective.near = Math.max(0.1, distance / 1000);
        perspective.far = distance * 8 + radius * 2;
        perspective.lookAt(0, 0, 0); perspective.updateProjectionMatrix();
        if (controls) {
          controls.target.set(0, 0, 0);
          controls.minDistance = Math.max(5, radius * 0.05);
          controls.maxDistance = distance * 6;
          controls.update();
        }
        perspective.updateMatrixWorld();
      }
    }
    resetCameraRef.current = fitCamera;
    const resize = (): void => {
      const rect = container.getBoundingClientRect();
      width = Math.max(1, rect.width); height = Math.max(1, rect.height);
      renderer.setSize(width, height, false);
      perspective.aspect = width / height; perspective.updateProjectionMatrix();
      updateOrtho();
    };
    resize(); fitCamera();
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    resizeObserver?.observe(container);
    if (!resizeObserver) window.addEventListener('resize', resize);

    const disposable: { dispose(): void }[] = [];
    function addLines(points: number[], color: number, opacity: number): void {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
      const material = new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthWrite: false });
      scene.add(new THREE.LineSegments(geometry, material));
      disposable.push(geometry, material);
    }
    if (dim === 2) {
      addLines([
        -halfW, -halfH, 0, halfW, -halfH, 0, halfW, -halfH, 0, halfW, halfH, 0,
        halfW, halfH, 0, -halfW, halfH, 0, -halfW, halfH, 0, -halfW, -halfH, 0,
      ], 0x3b829b, 0.85);
      addLines([-halfW, 0, -1, halfW, 0, -1, 0, -halfH, -1, 0, halfH, -1], 0x33465e, 0.4);
    } else {
      const box = new THREE.BoxGeometry(halfW * 2, halfH * 2, halfD * 2);
      const edges = new THREE.EdgesGeometry(box);
      box.dispose();
      const material = new THREE.LineBasicMaterial({ color: 0x3b829b, transparent: true, opacity: 0.65 });
      scene.add(new THREE.LineSegments(edges, material)); disposable.push(edges, material);
      const grid: number[] = [];
      for (let i = 0; i <= 16; i++) {
        const x = -halfW + halfW * 2 * i / 16, z = -halfD + halfD * 2 * i / 16;
        grid.push(x, -halfH, -halfD, x, -halfH, halfD, -halfW, -halfH, z, halfW, -halfH, z);
      }
      addLines(grid, 0x33465e, 0.3);
    }
    const capacity = MAX_PARTICLES;
    const glow = renderStyle === 'glow';
    const geometry = glow ? new THREE.PlaneGeometry(8.6, 8.6) : new THREE.SphereGeometry(2.6, 10, 8);
    const material = glow ? createGlowMaterial() : new THREE.MeshBasicMaterial({ color: 0xffffff });
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh); disposable.push(geometry, material, mesh);
    let renderedSnapshot: FrameSnapshot | null = null;
    let animationFrame = 0;
    let active = true;
    function render(): void {
      if (!active) return;
      try {
        const frame = latest.current.snapshot;
        if (frame !== renderedSnapshot) {
          renderedSnapshot = frame;
          mesh.count = frame ? Math.min(capacity, frame.count, Math.floor(frame.positions.length / 3), Math.floor(frame.colors.length / 3)) : 0;
          if (frame) {
            mesh.count = writeInstancePositions(mesh.instanceMatrix.array as Float32Array, frame.positions, mesh.count, dim, frame.scales);
            mesh.instanceColor!.array.set(frame.colors.subarray(0, mesh.count * 3));
            mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor!.needsUpdate = true;
          }
        }
        if (controls?.enabled) controls.update();
        renderer.render(scene, camera);
      } catch {
        active = false;
        cancelAnimationFrame(animationFrame);
        setError('[WebGL 渲染异常] 画面更新已中止');
        return;
      }
      animationFrame = requestAnimationFrame(render);
    }
    animationFrame = requestAnimationFrame(render);

    type Drag = { pointerId: number; mode: 'select' | 'pan'; x: number; y: number; lastX: number; lastY: number };
    let drag: Drag | null = null;
    const vector = new THREE.Vector3();
    function point(event: PointerEvent): { x: number; y: number } {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }
    function updateControls(): void { if (controls) controls.enabled = !shiftHeld && drag?.mode !== 'select'; }
    const showMarquee = (x: number, y: number): void => {
      if (!drag) return;
      Object.assign(marquee.style, { display: 'block', left: `${Math.min(drag.x, x)}px`, top: `${Math.min(drag.y, y)}px`,
        width: `${Math.abs(x - drag.x)}px`, height: `${Math.abs(y - drag.y)}px` });
    };
    const pointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || drag) return;
      container.focus({ preventScroll: true });
      shiftHeld = event.shiftKey;
      const { x, y } = point(event);
      if (shiftHeld || dim === 2) {
        drag = { pointerId: event.pointerId, mode: shiftHeld ? 'select' : 'pan', x, y, lastX: x, lastY: y };
        updateControls();
        if (drag.mode === 'select') showMarquee(x, y);
        canvas.setPointerCapture(event.pointerId);
        event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    function pointerMove(event: PointerEvent): void {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const { x, y } = point(event);
      if (drag.mode === 'select') showMarquee(x, y);
      else {
        panX -= (x - drag.lastX) * (orthographic.right - orthographic.left) / width / orthographic.zoom;
        panY += (y - drag.lastY) * (orthographic.top - orthographic.bottom) / height / orthographic.zoom;
        updateOrtho();
      }
      drag.lastX = x; drag.lastY = y;
      event.preventDefault(); event.stopImmediatePropagation();
    }
    const endDrag = (event: PointerEvent, select: boolean): void => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const previous = drag;
      drag = null; marquee.style.display = 'none'; updateControls();
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      event.stopImmediatePropagation();
      const frame = latest.current.snapshot;
      if (select && previous.mode === 'select' && frame) {
        const { x, y } = point(event);
        camera.updateMatrixWorld();
        const ids = findParticlesInScreenRect(frame.positions, frame.count, dim, (px, py, pz) => {
          vector.set(px, py, pz).applyMatrix4(camera.matrixWorldInverse);
          const inFront = vector.z < 0;
          vector.set(px, py, pz).project(camera);
          return { sx: (vector.x + 1) * width / 2, sy: (1 - vector.y) * height / 2,
            visible: inFront && vector.z >= -1 && vector.z <= 1 && Math.abs(vector.x) <= 1 && Math.abs(vector.y) <= 1 };
        }, { minX: previous.x, minY: previous.y, maxX: x, maxY: y });
        latest.current.onBoxSelect(ids, event.ctrlKey || event.metaKey);
      }
    };
    const pointerUp = (event: PointerEvent) => endDrag(event, true);
    const pointerCancel = (event: PointerEvent) => endDrag(event, false);
    function wheel(event: WheelEvent): void {
      if (dim !== 2) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1);
      orthographic.zoom = THREE.MathUtils.clamp(orthographic.zoom * Math.exp(-delta * 0.001), 0.25, 6);
      orthographic.updateProjectionMatrix();
    }
    const keyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Shift') { shiftHeld = true; updateControls(); }
      if (event.key === 'Escape' && container.contains(document.activeElement)) latest.current.onClearSelection?.();
    };
    function keyUp(event: KeyboardEvent): void {
      if (event.key === 'Shift') { shiftHeld = false; updateControls(); }
    }
    const blur = (): void => {
      shiftHeld = false;
      const pointerId = drag?.pointerId;
      drag = null; marquee.style.display = 'none'; updateControls();
      if (pointerId !== undefined && canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    };
    // Capture phase intercepts selection before OrbitControls sees pointer events.
    canvas.addEventListener('pointerdown', pointerDown, true);
    canvas.addEventListener('pointermove', pointerMove, true);
    canvas.addEventListener('pointerup', pointerUp, true);
    canvas.addEventListener('pointercancel', pointerCancel, true);
    canvas.addEventListener('lostpointercapture', pointerCancel);
    canvas.addEventListener('wheel', wheel, { passive: false });
    canvas.addEventListener('dblclick', fitCamera);
    window.addEventListener('keydown', keyDown); window.addEventListener('keyup', keyUp); window.addEventListener('blur', blur);

    return () => {
      active = false;
      cancelAnimationFrame(animationFrame); resizeObserver?.disconnect();
      window.removeEventListener('resize', resize);
      try { blur(); } catch { /* Pointer capture may already be lost */ }
      canvas.removeEventListener('pointerdown', pointerDown, true);
      canvas.removeEventListener('pointermove', pointerMove, true);
      canvas.removeEventListener('pointerup', pointerUp, true);
      canvas.removeEventListener('pointercancel', pointerCancel, true);
      canvas.removeEventListener('lostpointercapture', pointerCancel);
      canvas.removeEventListener('wheel', wheel); canvas.removeEventListener('dblclick', fitCamera);
      window.removeEventListener('keydown', keyDown); window.removeEventListener('keyup', keyUp); window.removeEventListener('blur', blur);
      try { controls?.dispose(); } catch { /* Controls may already be detached */ }
      for (const resource of disposable) {
        try { resource.dispose(); } catch { /* Continue releasing remaining resources */ }
      }
      scene.clear();
      try { renderer.dispose(); } catch { /* Context may already be lost */ }
      try { renderer.forceContextLoss(); } catch { /* Context loss may be unsupported */ }
      canvas.remove();
      resetCameraRef.current = () => {};
    };
  }, [accelerator, dim, halfW, halfH, halfD, renderStyle]);

  return (
    <div ref={containerRef} tabIndex={0} role="region" aria-label="粒子仿真视口"
      style={{ position: 'relative', width: '100%', height: '100%', minWidth: 0, minHeight: 0, overflow: 'hidden', background: '#070b12' }}>
      <div ref={marqueeRef} aria-hidden="true" style={{ position: 'absolute', display: 'none', pointerEvents: 'none', zIndex: 2,
        boxSizing: 'border-box', border: '1px solid #38bdf8', background: 'rgba(56, 189, 248, 0.12)' }} />
      <button type="button" onClick={() => resetCameraRef.current()} style={{ ...overlayStyle, right: 12, top: 12,
        border: '1px solid #33465e', background: '#0b1422', color: '#bae6fd', padding: '6px 9px', cursor: 'pointer' }}>
        [重置视角]
      </button>
      <div style={{ ...overlayStyle, bottom: 12, left: 12, right: 12, pointerEvents: 'none' }}>
        {dim === 2 ? '[2D 正交视图] 左键拖拽平移 | 滚轮缩放 | Shift+拖拽框选粒子'
          : '[3D 轨道视图] 左键旋转 | 右键平移 | 滚轮缩放 | Shift+拖拽框选粒子'}
      </div>
      {error && <div role="status" style={{ ...overlayStyle, top: '50%', left: 12 }}>{error}</div>}
    </div>
  );
}

export default ViewportCanvas;

