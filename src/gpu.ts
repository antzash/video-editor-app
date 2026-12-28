/**
 * The GPU device given to the tracker.
 *
 * MediaPipe's GPU engine (ML Drift) writes shaders with empty statements, a lone ";", which Safari refuses to compile.
 * The pipeline is then skipped without an exception and the tracker returns empty masks
 * (google-ai-edge/ml-drift issue 26). Shaders are cleaned here before Safari sees them.
 */

/** Removes statements that are only a ";". Those inside parentheses, as in for (;;), and in comments are kept. */
export function dropEmptyStatements(code: string): { code: string; dropped: number } {
  let out = '';
  let from = 0;
  let dropped = 0;
  let depth = 0;
  let last = ';'; // the last character that is not space or comment; a file may not start with ";" either
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      // WGSL block comments nest.
      let level = 1;
      i += 2;
      for (; i < code.length && level; i++) {
        if (code[i] === '*' && code[i + 1] === '/') level--, i++;
        else if (code[i] === '/' && code[i + 1] === '*') level++, i++;
      }
      i--;
      continue;
    }
    if (c === ' ' || c === '\n' || c === '\t' || c === '\r') continue;
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ';' && depth === 0 && (last === ';' || last === '{' || last === '}')) {
      out += code.slice(from, i);
      from = i + 1;
      dropped++;
      continue;
    }
    last = c;
  }
  return { code: dropped ? out + code.slice(from) : code, dropped };
}

export interface GpuLog {
  shaders: number;
  cleaned: number;
  /** Shaders the browser still refuses, and other GPU errors. */
  errors: string[];
  errorCount: number;
}

export interface Gpu { device: GPUDevice; log: GpuLog }

export async function openGpu(halfPrecision: boolean): Promise<Gpu> {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('This browser gives no access to the GPU.');
  const wanted: GPUFeatureName[] = halfPrecision ? ['shader-f16', 'subgroups'] : ['subgroups'];
  const limits = [
    'maxBufferSize',
    'maxStorageBufferBindingSize',
    'maxStorageBuffersPerShaderStage',
    'maxComputeWorkgroupStorageSize',
    'maxTextureDimension2D',
  ] as const;
  const device = await adapter.requestDevice({
    requiredFeatures: wanted.filter((f) => adapter.features.has(f)),
    requiredLimits: Object.fromEntries(limits.map((l) => [l, adapter.limits[l]])),
  });
  if (!device.adapterInfo && adapter.info) {
    try {
      Object.defineProperty(device, 'adapterInfo', { value: adapter.info, configurable: true });
    } catch {
      /* Only used to tune shaders. */
    }
  }

  const log: GpuLog = { shaders: 0, cleaned: 0, errors: [], errorCount: 0 };
  const note = (text: string) => {
    log.errorCount++;
    if (log.errors.length < 4 && !log.errors.includes(text)) log.errors.push(text.slice(0, 300));
  };
  device.addEventListener('uncapturederror', (e) => note((e as GPUUncapturedErrorEvent).error.message));
  void device.lost.then((info) => info.reason !== 'destroyed' && note(`GPU lost: ${info.message}`));

  const create = device.createShaderModule.bind(device);
  device.createShaderModule = (descriptor) => {
    const { code, dropped } = dropEmptyStatements(descriptor.code);
    log.shaders++;
    if (dropped) log.cleaned++;
    const module = create({ ...descriptor, code });
    void module
      .getCompilationInfo()
      .then(({ messages }) => {
        const bad = messages.find((m) => m.type === 'error');
        if (!bad) return;
        const line = code.split('\n')[bad.lineNum - 1]?.trim().slice(0, 120) ?? '';
        note(`shader: ${bad.message.slice(0, 140)} at "${line}"`);
      })
      .catch(() => {});
    return module;
  };
  return { device, log };
}
