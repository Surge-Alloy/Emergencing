/// <reference types="@webgpu/types" />
import type { Dimension, RenderStyle, WorldBounds } from './types';
import type { WebGpuAccelerator } from './webgpuEngine';

const PARTICLE_SHADER = `
struct Camera { view: mat4x4f, proj: mat4x4f, dim: u32, renderStyle: u32, _pad: vec2u }
@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var<storage, read> posMass: array<vec4f>;
@group(0) @binding(2) var<storage, read> visuals: array<vec4f>;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) color: vec3f }
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) iid: u32) -> Out {
  let quad = array<vec2f, 6>(vec2f(-1,-1), vec2f(1,-1), vec2f(-1,1), vec2f(-1,1), vec2f(1,-1), vec2f(1,1));
  let center = vec3f(posMass[iid].xy, select(0.0, posMass[iid].z, camera.dim == 3u));
  let vis = visuals[iid];
  var mv = camera.view * vec4f(center, 1.0);
  let scale = max(0.08, vis.w) * select(2.6, 4.3, camera.renderStyle == 0u);
  let p = quad[vi] * scale; mv.xy += p;
  var out: Out; out.pos = camera.proj * mv; out.uv = quad[vi]; out.color = vis.xyz; return out;
}
@fragment fn fs(in: Out) -> @location(0) vec4f {
  let r = length(in.uv); if (r > 1.0) { discard; }
  let core = exp(-r * r * 11.0); let halo = pow(1.0 - r, 2.3) * 0.52;
  if (camera.renderStyle == 0u) { return vec4f(in.color * (halo + core * 1.35) + vec3f(core * 0.42), clamp(core + halo, 0.0, 1.0)); }
  return vec4f(in.color, 1.0);
}
`;

const LINE_SHADER = `
struct Camera { view: mat4x4f, proj: mat4x4f, dim: u32, renderStyle: u32, _pad: vec2u }
@group(0) @binding(0) var<uniform> camera: Camera;
@vertex fn vs(@location(0) position: vec3f) -> @builtin(position) vec4f { return camera.proj * camera.view * vec4f(position, 1.0); }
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
    this.lineCount = points.length / 3 / 2;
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
    const layout = this.device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ] });
    const createPipeline = (descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> =>
      this.device.createRenderPipelineAsync?.(descriptor) ?? Promise.resolve(this.device.createRenderPipeline(descriptor));
    this.particlePipeline = await createPipeline({ layout: this.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module: particleModule, entryPoint: 'vs' }, fragment: { module: particleModule, entryPoint: 'fs', targets: [{ format: this.format, blend: this.cameraState.renderStyle === 'glow' ? { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } } : undefined }] }, primitive: { topology: 'triangle-list' }, depthStencil: { format: 'depth24plus', depthWriteEnabled: this.cameraState.renderStyle === 'solid', depthCompare: this.cameraState.renderStyle === 'solid' ? 'less' : 'always' } });
    this.linePipeline = await createPipeline({ layout: 'auto', vertex: { module: lineModule, entryPoint: 'vs', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] }, fragment: { module: lineModule, entryPoint: 'fs', targets: [{ format: this.format }] }, primitive: { topology: 'line-list' } });
    this.particleBindGroup = this.device.createBindGroup({ layout, entries: [
      { binding: 0, resource: { buffer: this.camera } },
      { binding: 1, resource: { buffer: this.accelerator.getRenderBuffers().posMass } },
      { binding: 2, resource: { buffer: this.accelerator.getRenderBuffers().renderVisuals } },
    ] });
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
    if (!this.particlePipeline || !this.particleBindGroup) return;
    const view = this.context.getCurrentTexture().createView();
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, clearValue: { r: 0.027, g: 0.043, b: 0.07, a: 1 }, loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: this.depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
    if (this.lineBindGroup) { pass.setPipeline(this.linePipeline); pass.setBindGroup(0, this.lineBindGroup); pass.setVertexBuffer(0, this.lineBuffer); pass.draw(this.lineCount); }
    pass.setPipeline(this.particlePipeline); pass.setBindGroup(0, this.particleBindGroup); pass.draw(6, Math.max(0, count)); pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  dispose(): void { this.camera.destroy(); this.depth.destroy(); this.lineBuffer.destroy(); }
}

