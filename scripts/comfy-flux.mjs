import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export async function generateFluxImage(api, prompt, onActivity, referenceImage) {
  // The FLUX.2 Klein 9B text-to-image workflow exported from ComfyUI.
  const node = (class_type, inputs) => ({ class_type, inputs });
  const workflow = {
    '9': node('SaveImage', { filename_prefix: 'AssetForge/Flux2-Klein', images: ['75:65', 0] }),
    '75:61': node('KSamplerSelect', { sampler_name: 'euler' }),
    '75:62': node('Flux2Scheduler', { steps: 20, width: ['75:68', 0], height: ['75:69', 0] }),
    '75:63': node('CFGGuider', { cfg: 5, model: ['75:70', 0], positive: ['75:74', 0], negative: ['75:67', 0] }),
    '75:64': node('SamplerCustomAdvanced', { noise: ['75:73', 0], guider: ['75:63', 0], sampler: ['75:61', 0], sigmas: ['75:62', 0], latent_image: ['75:66', 0] }),
    '75:65': node('VAEDecode', { samples: ['75:64', 0], vae: ['75:72', 0] }),
    '75:66': node('EmptyFlux2LatentImage', { width: ['75:68', 0], height: ['75:69', 0], batch_size: 1 }),
    '75:67': node('CLIPTextEncode', { text: '', clip: ['75:71', 0] }),
    '75:68': node('PrimitiveInt', { value: 1024 }),
    '75:69': node('PrimitiveInt', { value: 1024 }),
    '75:70': node('UNETLoader', { unet_name: 'flux-2-klein-base-9b.safetensors', weight_dtype: 'default' }),
    '75:71': node('CLIPLoader', { clip_name: 'qwen_3_8b_fp8mixed.safetensors', type: 'flux2', device: 'default' }),
    '75:72': node('VAELoader', { vae_name: 'full_encoder_small_decoder.safetensors' }),
    '75:73': node('RandomNoise', { noise_seed: randomInt(2 ** 47) }),
    '75:74': node('CLIPTextEncode', { text: prompt, clip: ['75:71', 0] }),
  };
  const request = async (path, options) => {
    try {
      return await fetch(api + path, { signal: AbortSignal.timeout(15000), ...options });
    } catch (error) {
      throw new Error(`Could not reach ComfyUI at ${api}: ${error.message}`, { cause: error });
    }
  };
  if (referenceImage) {
    const form = new FormData();
    form.set('image', new Blob([referenceImage], { type: 'image/png' }), randomUUID() + '.png');
    form.set('type', 'input');
    form.set('subfolder', 'AssetForge');
    const uploaded = await request('/upload/image', { method: 'POST', body: form });
    if (!uploaded.ok) throw new Error(`ComfyUI reference upload returned HTTP ${uploaded.status}.`);
    const image = await uploaded.json();
    if (typeof image.name !== 'string' || !image.name) throw new Error('ComfyUI returned no reference image filename.');
    const input = image.subfolder ? image.subfolder + '/' + image.name : image.name;

    // Single-reference branch from the ComfyUI FLUX.2 Klein 9B Image Edit template.
    workflow['80'] = node('LoadImage', { image: input });
    workflow['81'] = node('ImageScaleToTotalPixels', { image: ['80', 0], upscale_method: 'lanczos', megapixels: 1, resolution_steps: 1 });
    workflow['82'] = node('GetImageSize', { image: ['81', 0] });
    workflow['83'] = node('VAEEncode', { pixels: ['81', 0], vae: ['75:72', 0] });
    workflow['84'] = node('ReferenceLatent', { conditioning: ['75:74', 0], latent: ['83', 0] });
    workflow['85'] = node('ReferenceLatent', { conditioning: ['75:67', 0], latent: ['83', 0] });
    Object.assign(workflow['75:63'].inputs, { positive: ['84', 0], negative: ['85', 0] });
    for (const id of ['75:62', '75:66']) {
      Object.assign(workflow[id].inputs, { width: ['82', 0], height: ['82', 1] });
    }
    delete workflow['75:68'];
    delete workflow['75:69'];
  }
  const queued = await request('/prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: workflow }),
  });
  const job = await queued.json();
  if (!queued.ok || !job.prompt_id) {
    throw new Error(`ComfyUI rejected the Flux workflow: ${JSON.stringify(job.node_errors && Object.keys(job.node_errors).length ? job.node_errors : job.error ?? job)}`);
  }
  const id = job.prompt_id;
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const history = await request('/history/' + encodeURIComponent(id));
    if (!history.ok) throw new Error(`ComfyUI history returned HTTP ${history.status}.`);
    const entry = (await history.json())[id];
    onActivity?.();
    if (entry) {
      if (entry.status?.status_str === 'error') {
        const failure = entry.status.messages?.find(([event]) => event === 'execution_error')?.[1];
        throw new Error(`ComfyUI Flux job failed: ${failure?.exception_message ?? id}`);
      }
      const image = entry.outputs?.['9']?.images?.[0];
      if (!image) throw new Error(`ComfyUI completed job ${id} without a saved image.`);
      const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: image.type ?? 'output' });
      const download = await request('/view?' + query);
      if (!download.ok) throw new Error(`ComfyUI image download returned HTTP ${download.status}.`);
      return Buffer.from(await download.arrayBuffer());
    }
    await delay(1000);
  }
  throw new Error(`ComfyUI Flux job ${id} did not finish within 30 minutes.`);
}
