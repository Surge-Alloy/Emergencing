/// <reference types="@webgpu/types" />
import type { Dimension, RenderStyle, WorldBounds } from './types';
import type { WebGpuAccelerator } from './webgpuEngine';

export const PARTICLE_SHADER = `
struct Camera { view: mat4x4f, proj: mat4x4f, dim: u32, renderStyle: u32, pad: vec2u }
@group(0) @binding(0) var<uniform> camera: Camera;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec3f }
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) posMass: vec4f, @location(1) vis: vec4f) -> Out {
  var quad = array<vec2f, 6>(vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0), vec2f(-1.0,1.0), vec2f(1.0,-1.0), vec2f(1.0,1.0));
  let center = vec3f(posMass.xy, select(0.0, posMass.z, camera.dim == 3u));
  let mv0 = camera.view * vec4f(center, 1.0);
  let scale = max(0.08, vis.w) * select(2.6, 4.3, camera.renderStyle == 0u);
  let uv = quad[vi];
  let mv = vec4f(mv0.xy + uv * scale, mv0.zw);
  var vOut: Out; var clip = camera.proj * mv; clip.z = (clip.z + clip.w) * 0.5;
  vOut.pos = clip; vOut.uv = uv; vOut.color = vis.xyz; return vOut;
}
@fragment fn fs(vIn: Out) -> @location(0) vec4f {
  let r = length(vIn.uv); if (r > 1.0) { discard; }
  let core = exp(-r * r * 11.0); let halo = pow(1.0 - r, 2.3) * 0.52;
  if (camera.renderStyle == 0u) { return vec4f(vIn.color * (halo + core * 1.35) + vec3f(core * 0.42), clamp(core + halo, 0.0, 1.0)); }
  let nz = sqrt(max(0.0, 1.0 - r * r)); let lit = 0.52 + 0.48 * clamp(dot(normalize(vec3f(-0.35, 0.45, 0.82)), vec3f(vIn.uv, nz)), 0.0, 1.0); return vec4f(vIn.color * lit, 1.0);
}
`;

export const LINE_SHADER = `
struct Camera { view: mat4x4f, proj: mat4x4f, dim: u32, renderStyle: u32, pad: vec2u }
@group(0) @binding(0) var<uniform> camera: Camera;
@vertex fn vs(@location(0) position: vec3f) -> @builtin(position) vec4f { var clip = camera.proj * camera.view * vec4f(position, 1.0); clip.z = (clip.z + clip.w) * 0.5; return clip; }
@fragment fn fs() -> @location(0) vec4f { return vec4f(0.23, 0.51, 0.61, 0.85); }
`;

export interface WebGpuCameraState {
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
  dim: Dimension;
  renderStyle: RenderStyle;
}

export class WebGpuCanvasRenderer {
  readonly context: GPUCanvasContext;
  readonly format: GPUTextureFormat;
  private readonly device: GPUDevice;
  private readonly camera: GPUBuffer;
  private depth: GPUTexture;
  private depthView: GPUTextureView;
  private particlePipeline!: GPURenderPipeline;
  private linePipeline!: GPURenderPipeline;
  private particleBindGroup?: GPUBindGroup;
  private lineBindGroup?: GPUBindGroup;
  private readonly lineBuffer: GPUBuffer;
  private readonly lineCount: number;
  private cameraState: WebGpuCameraState;
  private width = 1;
  private disposed = false;
  private height = 1;
  readonly ready: Promise<void>;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly accelerator: WebGpuAccelerator,
    dim: Dimension, renderStyle: RenderStyle = 'glow', bounds: WorldBounds = { halfW: 1, halfH: 1, halfD: 1 }) {
    this.device = accelerator.getDevice();
    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('WebGPU 画布不可用');
    this.context = context;
    this.format = navigator.gpu.getPreferredCanvasFormat?.() ?? 'bgra8unorm';
    this.context.configure({ device: this.device, format: this.format, alphaMode: 'opaque' });
    this.camera = this.device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const points: number[] = [];
    const add = (a: number[], b: number[]) => points.push(...a, ...b);
    if (dim === 2) {
      add([-bounds.halfW, -bounds.halfH, 0], [bounds.halfW, -bounds.halfH, 0]); add([bounds.halfW, -bounds.halfH, 0], [bounds.halfW, bounds.halfH, 0]);
      add([bounds.halfW, bounds.halfH, 0], [-bounds.halfW, bounds.halfH, 0]); add([-bounds.halfW, bounds.halfH, 0], [-bounds.halfW, -bounds.halfH, 0]);
      add([-bounds.halfW, 0, 0], [bounds.halfW, 0, 0]); add([0, -bounds.halfH, 0], [0, bounds.halfH, 0]);
    } else {
      const x = [-bounds.halfW, bounds.halfW], y = [-bounds.halfH, bounds.halfH], z = [-bounds.halfD, bounds.halfD];
      for (const yy of y) for (const zz of z) add([x[0], yy, zz], [x[1], yy, zz]);
      for (const xx of x) for (const zz of z) add([xx, y[0], zz], [xx, y[1], zz]);
      for (const xx of x) for (const yy of y) add([xx, yy, z[0]], [xx, yy, z[1]]);
      for (let i = 0; i <= 16; i++) { const xx = -bounds.halfW + bounds.halfW * 2 * i / 16; const zz = -bounds.halfD + bounds.halfD * 2 * i / 16; add([xx, -bounds.halfH, -bounds.halfD], [xx, -bounds.halfH, bounds.halfD]); add([-bounds.halfW, -bounds.halfH, zz], [bounds.halfW, -bounds.halfH, zz]); }
    }
    this.lineCount = points.length / 3;
    this.lineBuffer = this.device.createBuffer({ size: Math.max(12, points.length * 4), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(this.lineBuffer, 0, new Float32Array(points));
    this.depth = this.device.createTexture({ size: [1, 1, 1], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.depthView = this.depth.createView();
    const identity = new Float32Array(16); identity[0] = identity[5] = identity[10] = identity[15] = 1;
    this.cameraState = { viewMatrix: identity.slice(), projectionMatrix: identity.slice(), dim, renderStyle };
    this.setCamera(this.cameraState);
    this.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    const [particleModule, lineModule] = [PARTICLE_SHADER, LINE_SHADER].map(code => this.device.createShaderModule({ code }));
    for (const [name, module] of [['PARTICLE_SHADER', particleModule], ['LINE_SHADER', lineModule]] as const) {
      const info = await module.getCompilationInfo?.();
      const errors = info?.messages.filter(message => message.type === 'error') ?? [];
      if (errors.length) throw new Error(`${name} WGSL 编译失败: ${errors.map(message => message.message).join('; ')}`);
    }
    const layout = this.device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }] });
    const createPipeline = (descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> =>
      this.device.createRenderPipelineAsync?.(descriptor) ?? Promise.resolve(this.device.createRenderPipeline(descriptor));
    this.particlePipeline = await createPipeline({ layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: particleModule, entryPoint: 'vs', buffers: [{ arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] }, { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x4' }] }] }, fragment: { module: particleModule, entryPoint: 'fs', targets: [{ format: this.format, blend: this.cameraState.renderStyle === 'glow' ? { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } } : undefined }] }, primitive: { topology: 'triangle-list' }, depthStencil: { format: 'depth24plus', depthWriteEnabled: this.cameraState.renderStyle === 'solid', depthCompare: this.cameraState.renderStyle === 'solid' ? 'less' : 'always' } });
    this.linePipeline = await createPipeline({ layout: 'auto', vertex: { module: lineModule, entryPoint: 'vs', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] }, fragment: { module: lineModule, entryPoint: 'fs', targets: [{ format: this.format }] }, primitive: { topology: 'line-list' }, depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' } });
    this.particleBindGroup = this.device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: this.camera } }] });
    this.lineBindGroup = this.device.createBindGroup({ layout: this.linePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: this.camera } }] });
  }

  resize(width: number, height: number, pixelRatio = 1): void {
    this.width = Math.max(1, Math.floor(width * pixelRatio)); this.height = Math.max(1, Math.floor(height * pixelRatio));
    this.canvas.width = this.width; this.canvas.height = this.height;
    this.depth.destroy();
    const next = this.device.createTexture({ size: [this.width, this.height, 1], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    this.depth = next;
    this.depthView = next.createView();
  }

  setCamera(state: WebGpuCameraState): void {
    this.cameraState = state;
    const bytes = new ArrayBuffer(160); const f = new Float32Array(bytes); const u = new Uint32Array(bytes);
    f.set(state.viewMatrix, 0); f.set(state.projectionMatrix, 16); u[32] = state.dim; u[33] = state.renderStyle === 'glow' ? 0 : 1;
    this.device.queue.writeBuffer(this.camera, 0, bytes);
  }

  render(count: number): void {
    if (this.disposed || !this.particlePipeline || !this.particleBindGroup || this.width <= 0 || this.height <= 0) return;
    const view = this.context.getCurrentTexture().createView();
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, clearValue: { r: 0.027, g: 0.043, b: 0.07, a: 1 }, loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: this.depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
    if (this.lineBindGroup) { pass.setPipeline(this.linePipeline); pass.setBindGroup(0, this.lineBindGroup); pass.setVertexBuffer(0, this.lineBuffer); pass.draw(this.lineCount); }
    const { posMass, renderVisuals } = this.accelerator.getRenderBuffers(); pass.setPipeline(this.particlePipeline); pass.setBindGroup(0, this.particleBindGroup); pass.setVertexBuffer(0, posMass); pass.setVertexBuffer(1, renderVisuals); pass.draw(6, Math.max(0, count)); pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  dispose(): void { if (this.disposed) return; this.disposed = true; this.camera.destroy(); this.depth.destroy(); this.lineBuffer.destroy(); }
}


