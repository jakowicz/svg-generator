#!/usr/bin/env node
/**
 * Local-only artwork pipeline:
 * name -> Gemma prompt -> Flux PNG.
 *
 * It deliberately binds to loopback only and does not use a shell, so prompt
 * text and output paths cannot become shell commands.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAGENTA_KEY_BACKGROUND_DESCRIPTION, makeMagentaBackgroundTransparent, PNG_CHROMA_KEY_VERSION, PNG_TRANSPARENCY_VERSION } from './png-transparency.mjs';

import { generateFluxImage } from './comfy-flux.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceDirectory = resolve(process.cwd());
const uiFile = resolve(scriptDirectory, '..', 'tools/asset-forge/index.html');
const projectConfigFile = resolve(workspaceDirectory, 'asset-forge.config.json');
const historyFile = resolve(workspaceDirectory, '.asset-forge-history.json');
const jobStoreFile = resolve(workspaceDirectory, '.asset-forge-queue.json');
const jobStoreTemporaryFile = resolve(workspaceDirectory, '.asset-forge-queue.json.tmp');
// Docker uses a bridge network, so its loopback interface cannot reach an
// Ollama process running on the host. Keep the local defaults, while allowing
// Compose to point at Docker Desktop's host gateway and expose the HTTP server.
const host = process.env.ASSET_FORGE_HOST ?? '127.0.0.1';
const port = Number(process.env.ASSET_FORGE_PORT ?? 4177);
const ollamaApi = (process.env.OLLAMA_API_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
const comfyApi = (process.env.COMFYUI_API_URL ?? 'http://127.0.0.1:8188').replace(/\/+$/, '');
const defaultModel = 'x/flux2-klein:9b';
const fluxModels = Object.freeze([
  { id: 'x/flux2-klein:9b', label: 'Flux Klein 9B — best quality (default)' },
  { id: 'x/flux2-klein:4b', label: 'Flux Klein 4B — faster' },
]);
const qwenImageEditModel = 'qwen-image-edit';
const promptModel = 'gemma4:12b';
const qwenHostApi = (process.env.QWEN_HOST_API_URL ?? '').replace(/\/+$/, '');
const qwenBridgeKeyFile = process.env.QWEN_BRIDGE_KEY_FILE ?? resolve(homedir(), '.config/asset-forge/qwen-bridge-key');
const qwenBridgePath = '/api/local/qwen-image-edit';
const qwenBridgeBodyLimit = 24 * 1024 * 1024;
const qwenPython = resolve(scriptDirectory, '..', '.venv-qwen-image-edit', 'bin', 'python');
const qwenImageEditScript = resolve(scriptDirectory, 'qwen-image-edit.py');
const assetNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const defaultStyle = {
  id: 'default-game',
  label: 'Default game artwork',
  prompt: 'high-detail 2D fantasy game illustration with clean ink outlines, smooth hand-painted shading, crisp materials, strong silhouettes, and balanced colours; no pixel art, pixelated rendering, blocky sprite aesthetic, 16-bit look, or retro pixel treatment',
};
const assetRootCandidates = ['public/assets/svg', 'assets/svg', 'public/assets', 'assets', 'src/assets'];
const backgroundRequirement = `Hard requirement: use a ${MAGENTA_KEY_BACKGROUND_DESCRIPTION} background. Never use pink, magenta, fuchsia, or colours close to #FF00FF anywhere in the subject. Do not use transparency, gradients, scenery, frames, floor shadows, or environmental background elements.`;
const compositionRequirement = 'Hard requirement: compose for a square game-asset canvas. Centre the complete subject and make its longest dimension fill approximately 88% of the canvas. Keep a consistent 6% safe margin on every side: no part of the subject may touch, cross, or be cropped by an image edge. The solid magenta background must extend to every canvas edge.';
const summonAnimationStates = [
  { id: 'charge', label: 'Charge', poses: [
    { id: 'grounded-sphere', label: 'Grounded sphere', instruction: 'Plant the body in a low braced stance and gather one large, clearly visible glowing energy sphere between the forward limbs.' },
    { id: 'skyward-channel', label: 'Skyward channel', instruction: 'Face upward with limbs or wings raised high, visibly drawing a vertical column of magical energy down from above.' },
    { id: 'twin-orbs', label: 'Twin orbs', instruction: 'Hold two distinct glowing energy orbs wide apart on either side of the body, with a tense, symmetrical charging silhouette.' },
    { id: 'rune-circle', label: 'Rune circle', instruction: 'Stand at the centre of a bright circular rune on the ground, with energy spiralling upward around the body.' },
    { id: 'coiled-power', label: 'Coiled power', instruction: 'Crouch or coil tightly as bands of energy wrap around the body, clearly compressing power before release.' },
    { id: 'forward-guard', label: 'Forward guard', instruction: 'Lean forward behind a large magical shield or aura, one limb extended and visibly charging power at its tip.' },
    { id: 'wing-spread', label: 'Wing spread', instruction: 'Spread wings, cloak, fins, or outer silhouette to their widest clear shape while glowing energy builds at the chest or core.' },
    { id: 'floating-charge', label: 'Floating charge', instruction: 'Hover slightly above the ground with a strong glowing aura below, limbs drawn inward while magical particles converge on the body.' },
    { id: 'crystal-focus', label: 'Crystal focus', instruction: 'Focus energy into a single bright crystal-like point directly in front of the body, with a deliberate ritual-like stance.' },
    { id: 'storm-gather', label: 'Storm gather', instruction: 'Brace against swirling wind, sparks, and small energy arcs that visibly converge toward the body from several directions.' },
  ] },
  { id: 'attack', label: 'Attack', poses: [
    { id: 'forward-blast', label: 'Forward blast', instruction: 'Turn the body toward the target and release one large magical blast straight forward from fully extended limbs, mouth, or core.' },
    { id: 'sweeping-arc', label: 'Sweeping arc', instruction: 'Use a broad sideways sweep that leaves one unmistakable curved arc of magic across the front of the body.' },
    { id: 'ground-slam', label: 'Ground slam', instruction: 'Strike or slam the ground with force, creating a bright radial burst and visible cracks or shockwave beneath the body.' },
    { id: 'aerial-dive', label: 'Aerial dive', instruction: 'Lean or dive diagonally forward through the air, with a clear trailing streak of magic behind the body.' },
    { id: 'projectile-volley', label: 'Projectile volley', instruction: 'Fire three clearly separated magical projectiles in a fan pattern away from the body.' },
    { id: 'cone-burst', label: 'Cone burst', instruction: 'Release a wide cone-shaped burst of magic directly ahead, with the body anchored behind the expanding effect.' },
    { id: 'lightning-strike', label: 'Lightning strike', instruction: 'Call down or project one bold zig-zag lightning strike, with the body in a forceful outstretched casting pose.' },
    { id: 'spinning-strike', label: 'Spinning strike', instruction: 'Twist the body into a dynamic spinning attack, leaving a circular ring of magical motion around it.' },
    { id: 'lunge-impact', label: 'Lunge impact', instruction: 'Lunge hard forward at the exact moment of impact, with one large starburst or hit flash at the leading edge.' },
    { id: 'beam-channel', label: 'Beam channel', instruction: 'Hold a stable, unmistakable firing stance while a continuous thick beam of energy projects straight out from the body.' },
  ] },
  { id: 'exit', label: 'Exit', poses: [
    { id: 'rising-dissolve', label: 'Rising dissolve', instruction: 'Rise upward while the lower body dissolves into clearly visible magical particles and mist.' },
    { id: 'portal-step', label: 'Portal step', instruction: 'Turn toward a bright circular portal behind the body and take a clear step or retreat into it.' },
    { id: 'spiral-fade', label: 'Spiral fade', instruction: 'Remain upright while a strong spiral of energy wraps around the body and visibly carries particles away.' },
    { id: 'winged-ascent', label: 'Winged ascent', instruction: 'Angle upward in flight with wings, cloak, fins, or outer silhouette clearly trailing fading magical light.' },
    { id: 'kneeling-release', label: 'Kneeling release', instruction: 'Lower into a calm kneeling or bowed pose as the gathered energy leaves the body in soft outward waves.' },
    { id: 'backward-vanish', label: 'Backward vanish', instruction: 'Lean or move backward with the front of the body still visible while the rear dissolves into fading particles.' },
    { id: 'shattered-light', label: 'Shattered light', instruction: 'Break apart into a controlled cloud of glowing shards or motes, while the central silhouette remains briefly recognisable.' },
    { id: 'calm-descend', label: 'Calm descend', instruction: 'Descend gently with a relaxed, calm silhouette as the surrounding aura reduces to a few fading sparkles.' },
    { id: 'smoke-trail', label: 'Smoke trail', instruction: 'Turn away and depart with a long, clear magical smoke or mist trail flowing behind the body.' },
    { id: 'return-sigil', label: 'Return sigil', instruction: 'Stand over a glowing return sigil as a vertical shaft of light lifts the body away into small fading particles.' },
  ] },
];

function assetFileName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('Enter a name for the artwork.');
  if (name.trim().length > 120) throw new Error('Artwork names must be 120 characters or fewer.');
  const fileName = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!assetNamePattern.test(fileName)) throw new Error('Use a name containing at least one letter or number.');
  return fileName;
}

function splitArtworkEntries(value) {
  const entries = [];
  let current = '';
  let parentheses = 0;
  for (const character of value) {
    if (character === '(') parentheses += 1;
    if (character === ')') {
      parentheses -= 1;
      if (parentheses < 0) throw new Error('Artwork guidance contains an unmatched closing parenthesis.');
    }
    if (character === ',' && parentheses === 0) {
      entries.push(current.trim());
      current = '';
    } else {
      current += character;
    }
  }
  if (parentheses !== 0) throw new Error('Artwork guidance contains an unmatched opening parenthesis.');
  entries.push(current.trim());
  return entries;
}

function artworkEntries(value) {
  if (typeof value !== 'string') throw new Error('Enter one or more artwork names.');
  const entries = splitArtworkEntries(value);
  if (entries.length > 20) throw new Error('Queue no more than 20 artwork names at once.');
  if (entries.some((entry) => !entry)) throw new Error('Remove empty names from the comma-separated list.');
  const parsed = entries.map((entry) => {
    const match = entry.match(/^([^()]+?)(?:\s*\(([^()]+)\))?$/);
    if (!match) throw new Error('Use guidance in one pair of brackets, for example: Mika (blue clothing, child, red hair).');
    const name = match[1].trim();
    const guidance = match[2]?.trim();
    if (guidance && guidance.length > 700) throw new Error('Artwork guidance must be 700 characters or fewer.');
    return { name, ...(guidance ? { guidance, subjectName: `${name} (${guidance})` } : {}) };
  });
  const fileNames = parsed.map(({ name }) => assetFileName(name));
  if (new Set(fileNames).size !== fileNames.length) throw new Error('Each artwork name must produce a unique file name.');
  return parsed;
}

function summonAnimationState(stateId) {
  const state = summonAnimationStates.find((candidate) => candidate.id === stateId);
  if (!state) throw new Error('Summon animation state is invalid.');
  return state;
}

function summonAnimationPose(stateId, poseId, instruction) {
  const state = summonAnimationState(stateId);
  const pose = state.poses.find((candidate) => candidate.id === poseId);
  if (!pose) throw new Error(`Choose a valid ${state.label.toLowerCase()} pose.`);
  if (typeof instruction !== 'string' || !instruction.trim()) throw new Error(`${state.label} pose instructions cannot be empty.`);
  const finalInstruction = instruction.trim();
  if (finalInstruction.length > 900) throw new Error(`${state.label} pose instructions must be 900 characters or fewer.`);
  return { state, pose, instruction: finalInstruction };
}

function artworkCategory(outputDirectory) {
  const configuredFolder = projectConfig.outputFolders.find((folder) => folder.path === outputDirectory);
  if (configuredFolder?.category) return configuredFolder.category;
  const categories = {
    summons: 'a summon creature',
    characters: 'a playable character',
    npcs: 'a non-player character',
    enemies: 'an enemy or boss',
    terrain: 'terrain artwork',
    props: 'a reusable map prop',
    buildings: 'a building exterior',
    interiors: 'interior artwork',
    landmarks: 'a major landmark',
    items: 'a game item',
    equipment: 'a weapon or equipment item',
    effects: 'a magic or visual effect',
    ui: 'a user-interface asset',
  };
  const key = typeof outputDirectory === 'string' ? outputDirectory.split('/').at(-1) : undefined;
  return categories[key] ?? 'game artwork';
}

function selectedOutputFolder(outputDirectory) {
  const selectedFolder = projectConfig.outputFolders.find((folder) => folder.path === outputDirectory);
  if (!selectedFolder) throw new Error('Choose an output folder provided by this project.');
  return selectedFolder;
}

function artworkStyle(style) {
  const selectedStyle = projectConfig.styles.find((candidate) => candidate.id === style);
  if (!selectedStyle) throw new Error('Choose a supported artwork style.');
  return selectedStyle.prompt;
}

function isSupportedModel(model) {
  return model === qwenImageEditModel || fluxModels.some((candidate) => candidate.id === model);
}

function normaliseFolder(folder) {
  if (!folder || typeof folder !== 'object' || typeof folder.path !== 'string') return undefined;
  const path = folder.path.trim().replace(/^\.\//, '');
  const absolutePath = resolve(workspaceDirectory, path);
  if (!path || !absolutePath.startsWith(`${workspaceDirectory}/`)) return undefined;
  const id = typeof folder.id === 'string' && /^[a-z0-9-]+$/.test(folder.id) ? folder.id : assetFileName(path.split('/').at(-1));
  return {
    id,
    path,
    label: typeof folder.label === 'string' && folder.label.trim() ? folder.label.trim() : path.split('/').at(-1),
    category: typeof folder.category === 'string' && folder.category.trim() ? folder.category.trim() : `artwork for the ${path.split('/').at(-1)} folder`,
  };
}

function normaliseStyle(style) {
  if (!style || typeof style !== 'object' || typeof style.id !== 'string' || typeof style.label !== 'string' || typeof style.prompt !== 'string') return undefined;
  if (!/^[a-z0-9-]+$/.test(style.id) || !style.label.trim() || !style.prompt.trim()) return undefined;
  return { id: style.id, label: style.label.trim(), prompt: style.prompt.trim() };
}

async function discoverOutputFolders() {
  for (const candidate of assetRootCandidates) {
    try {
      const entries = await readdir(resolve(workspaceDirectory, candidate), { withFileTypes: true });
      const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => normaliseFolder({ path: `${candidate}/${entry.name}` })).filter(Boolean);
      if (directories.length) return directories;
    } catch { /* Try the next conventional asset root. */ }
  }
  return [];
}

async function loadProjectConfig() {
  let configured = {};
  try {
    configured = JSON.parse(await readFile(projectConfigFile, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`Could not read asset-forge.config.json: ${error.message}`);
  }
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) throw new Error('asset-forge.config.json must contain a JSON object.');
  const outputFolders = Array.isArray(configured.outputFolders)
    ? configured.outputFolders.map(normaliseFolder).filter(Boolean)
    : await discoverOutputFolders();
  const styles = Array.isArray(configured.styles)
    ? configured.styles.map(normaliseStyle).filter(Boolean)
    : [defaultStyle];
  if (!outputFolders.length) throw new Error('No artwork output folders were found. Add asset-forge.config.json or create a conventional assets folder.');
  return { outputFolders, styles: styles.length ? styles : [defaultStyle] };
}

const projectConfig = await loadProjectConfig();

function json(response, status, payload) {
  if (response.headersSent || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function requestBody(request, limit = 32_000) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > limit) throw new Error('Request is too large.');
  }
  try { return JSON.parse(body); } catch { throw new Error('Request body must be valid JSON.'); }
}

function stripTerminalCodes(value) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

async function generateTextWithOllama(model, prompt, onActivity) {
  let response;
  try {
    response = await fetch(`${ollamaApi}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt, stream: true }),
    });
  } catch (error) {
    throw new Error(`Could not reach Ollama at ${ollamaApi}. Start Ollama and try again. (${error.message})`);
  }
  if (!response.ok || !response.body) throw new Error(`Ollama could not start ${model}: ${await response.text()}`);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let generated = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        generated += event.response ?? '';
        onActivity?.();
      } catch { /* Ignore any incomplete/non-JSON transport line. */ }
    }
  }
  if (buffer.trim()) {
    const event = JSON.parse(buffer);
    generated += event.response ?? '';
    onActivity?.();
  }
  return generated;
}

async function createArtworkPrompt({ name, subjectName = name, outputDirectory, style = projectConfig.styles[0].id, animationState, animationPoseId, animationPoseInstruction }, onActivity) {
  const assetName = assetFileName(name);
  const category = artworkCategory(outputDirectory);
  const styleDescription = artworkStyle(style);
  const folderId = selectedOutputFolder(outputDirectory).id;
  const fullBodyRequirement = ['characters', 'npcs', 'enemies'].includes(folderId)
    ? 'Hard composition rule: this is a full-body game character asset. Show the complete figure from head to feet, including both arms and footwear, in a standing or active pose. Never generate a headshot, bust, portrait crop, waist-up view, or cut-off limbs.'
    : '';
  const selectedPose = animationState ? summonAnimationPose(animationState, animationPoseId, animationPoseInstruction) : undefined;
  const stateDirection = selectedPose ? `This is the ${selectedPose.state.label.toLowerCase()} animation pose for the existing summon. Its required pose is: ${selectedPose.instruction} Preserve the summon’s identity, proportions, palette, and visual style across all of its animation poses.` : '';
  const instruction = `You write concise, production-ready image prompts. Create a single Flux image-generation prompt for "${subjectName.trim()}", which is ${category}. Use this visual style: ${styleDescription}. Describe only that named ${category}; preserve a clean, centred silhouette at game UI size, with no visible words, letters, typography, watermark, signature, logo, frame, UI, scenery, or cropped parts. Hard visual rule: use smooth, high-resolution illustrated rendering with clean curves and fine detail. Do not use pixel art, pixelated rendering, a blocky sprite aesthetic, 16-bit styling, low-resolution texture, or retro pixel treatment. ${fullBodyRequirement} ${stateDirection} ${compositionRequirement} ${backgroundRequirement} Do not mention SVG, vectorisation, Flux, or this instruction. Return only the final prompt in one paragraph.`;
  const prompt = stripTerminalCodes(await generateTextWithOllama(promptModel, instruction, onActivity)).trim();
  if (!prompt) throw new Error('Gemma returned an empty prompt. Make sure gemma4:12b is installed and try again.');
  return { prompt, model: promptModel, assetName, category, style };
}

async function generateImageWithOllama(model, prompt, onActivity, referenceImage) {
  let response;
  try {
    response = await fetch(`${ollamaApi}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt, stream: false, ...(referenceImage ? { images: [referenceImage.toString('base64')] } : {}) }),
    });
  } catch (error) {
    throw new Error(`Could not reach Ollama at ${ollamaApi}. Start Ollama and try again. (${error.message})`);
  }
  const result = await response.json();
  if (!response.ok) throw new Error(`Ollama could not generate an image with ${model}: ${result.error ?? 'Unknown error.'}`);
  if (typeof result.image !== 'string' || !result.image) throw new Error(`Ollama completed ${model} without returning PNG image data.`);
  onActivity?.();
  return Buffer.from(result.image, 'base64');
}

async function loadReferenceImage(referenceImagePath) {
  if (!referenceImagePath) return undefined;
  if (typeof referenceImagePath !== 'string') throw new Error('Reference image path is invalid.');
  const resolvedPath = resolve(referenceImagePath);
  if (relative(workspaceDirectory, resolvedPath).startsWith('..')) throw new Error('Reference image must be inside this project.');
  try {
    return await readFile(resolvedPath);
  } catch (error) {
    throw new Error(`Could not read the animation reference image: ${error.message}`);
  }
}

async function generateImageWithQwen(prompt, referenceImagePath, onActivity) {
  if (!referenceImagePath) throw new Error('Qwen animation poses require the original summon PNG as a reference image.');
  const reference = await loadReferenceImage(referenceImagePath);
  if (!qwenHostApi) return runNativeQwen(prompt, reference, onActivity);

  let response;
  try {
    const key = (await readFile(qwenBridgeKeyFile, 'utf8')).trim();
    response = await fetch(qwenHostApi + qwenBridgePath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-asset-forge-qwen': key },
      body: JSON.stringify({ prompt, image: reference.toString('base64') }),
      signal: AbortSignal.timeout(45 * 60 * 1000),
    });
  } catch (error) {
    throw new Error(`Could not reach native Asset Forge for Qwen at ${qwenHostApi}: ${error.cause?.code ?? error.message}`);
  }
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error(`Native Qwen response did not complete: ${error.cause?.code ?? error.message}`);
  }
  if (!response.ok || result?.error) throw new Error(result?.error ?? `Native Qwen returned HTTP ${response.status}.`);
  if (typeof result?.image !== 'string' || !result.image) throw new Error('Native Qwen returned no image.');
  onActivity?.();
  return Buffer.from(result.image, 'base64');
}

let nativeQwenQueue = Promise.resolve();
function runNativeQwen(prompt, reference, onActivity) {
  const job = nativeQwenQueue.then(() => generateNativeQwen(prompt, reference, onActivity));
  nativeQwenQueue = job.catch(() => {});
  return job;
}

async function generateNativeQwen(prompt, reference, onActivity) {
  try {
    await Promise.all([access(qwenPython, constants.X_OK), access(qwenImageEditScript, constants.R_OK)]);
  } catch {
    throw new Error('Qwen Image Edit is not installed in the native Asset Forge runtime.');
  }

  const temporaryDirectory = await mkdtemp(resolve(tmpdir(), 'asset-forge-qwen-'));
  const referencePath = resolve(temporaryDirectory, 'reference.png');
  const outputPath = resolve(temporaryDirectory, 'pose.png');
  try {
    await writeFile(referencePath, reference);
    await new Promise((resolveGeneration, rejectGeneration) => {
      const child = spawn(qwenPython, [qwenImageEditScript, '--input', referencePath, '--output', outputPath, '--prompt', prompt], { cwd: workspaceDirectory });
      let diagnostics = '';
      const record = (chunk) => {
        diagnostics = `${diagnostics}${chunk}`.slice(-4_000);
        onActivity?.();
      };
      child.stdout.on('data', record);
      child.stderr.on('data', record);
      child.once('error', (error) => rejectGeneration(new Error(`Could not start Qwen Image Edit: ${error.message}`)));
      child.once('close', (code) => {
        if (code === 0) resolveGeneration();
        else rejectGeneration(new Error(`Qwen Image Edit failed${diagnostics ? `: ${stripTerminalCodes(diagnostics).trim()}` : ` with exit code ${code}`}`));
      });
    });
    return await readFile(outputPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function forgeAsset({ outputDirectory, name, subjectName = name, style = projectConfig.styles[0].id, model = defaultModel, overwrite = false, animationState, animationPoseId, animationPoseLabel, animationPoseInstruction, referenceImagePath }, reportProgress = () => {}, reportActivity = () => {}) {
  const assetName = assetFileName(name);
  const folder = selectedOutputFolder(outputDirectory);
  if (typeof model !== 'string' || !isSupportedModel(model)) throw new Error('Choose a supported image model.');

  const outputFolder = resolve(workspaceDirectory, folder.path);
  await access(outputFolder, constants.W_OK);
  const pngPath = resolve(outputFolder, `${assetName}.png`);
  if (!overwrite) {
    for (const path of [pngPath]) {
      try { await access(path, constants.F_OK); throw new Error(`${path} already exists. Enable overwrite or choose another artwork name.`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  reportProgress(`Running Gemma 4 12B for the ${style} style prompt…`, 1, 'gemma');
  const promptResult = await createArtworkPrompt({ name, subjectName, outputDirectory, style, animationState, animationPoseId, animationPoseInstruction }, reportActivity);
  const isQwenImageEdit = model === qwenImageEditModel;
  reportProgress(isQwenImageEdit ? 'Running Qwen Image Edit on Apple Metal (this can take 10–15 minutes)…' : `Running Flux (${model})…`, 2, isQwenImageEdit ? 'qwen' : 'flux');
  const referenceImage = isQwenImageEdit ? undefined : await loadReferenceImage(referenceImagePath);
  const referenceRequirement = referenceImage ? 'The supplied reference image is authoritative: preserve that exact character identity, silhouette, palette, costume, proportions, and rendering style. Change only the requested animation pose; do not invent a different creature or redesign it.' : '';
  const qwenPoseRequirement = isQwenImageEdit && animationState
    ? `NON-NEGOTIABLE POSE REQUIREMENT: Create the ${summonAnimationState(animationState).label.toUpperCase()} pose exactly as follows: ${animationPoseInstruction}. This output must have a clearly different full-body silhouette and action from the reference image. Do not keep the reference pose or make only a subtle change. Preserve the exact summon identity, costume, colours, and rendering style while obeying this pose requirement.`
    : '';
  const fullPrompt = `${promptResult.prompt}\n\n${referenceRequirement}\n\n${qwenPoseRequirement}\n\n${compositionRequirement}\n${backgroundRequirement}`;
  const pngData = isQwenImageEdit
    ? await generateImageWithQwen(fullPrompt, referenceImagePath, reportActivity)
    : model === defaultModel
      ? await generateFluxImage(comfyApi, fullPrompt, reportActivity, referenceImage)
      : await generateImageWithOllama(model, fullPrompt, reportActivity, referenceImage);
  reportProgress('Removing the reserved magenta background for Unity-ready transparency…', 3, 'transparent');
  const { pngData: transparentPng } = makeMagentaBackgroundTransparent(pngData);
  reportProgress('Saving the transparent PNG into the selected folder…', 4, 'save');
  await writeFile(pngPath, transparentPng);
  return { pngPath, model, assetName, style, folderId: folder.id, animationState, animationPoseId, animationPoseLabel, animationPoseInstruction, transparentBackground: true, transparencyMethod: 'magenta-key', transparencyVersion: PNG_CHROMA_KEY_VERSION };
}

const jobs = new Map();
const queuedJobIds = [];
let runningJob = false;
let nextJobId = 1;
let jobStoreWrite = Promise.resolve();

function guidanceFromJob(job) {
  const directGuidance = typeof job.guidance === 'string' ? job.guidance.trim() : '';
  if (directGuidance) return directGuidance;
  const payloadGuidance = typeof job.payload?.guidance === 'string' ? job.payload.guidance.trim() : '';
  if (payloadGuidance) return payloadGuidance;
  const subjectName = typeof job.payload?.subjectName === 'string' ? job.payload.subjectName.trim() : '';
  const name = typeof job.name === 'string' ? job.name.trim() : '';
  const prefix = `${name} (`;
  return subjectName.startsWith(prefix) && subjectName.endsWith(')') ? subjectName.slice(prefix.length, -1).trim() : undefined;
}

function publicJob(job) {
  const { payload, ...details } = job;
  const guidance = guidanceFromJob(job);
  const folder = projectConfig.outputFolders.find((candidate) => candidate.path === payload?.outputDirectory);
  const model = job.result?.model ?? payload?.model ?? defaultModel;
  return {
    ...details,
    model,
    ...(folder ? { folderId: folder.id, assetType: folder.label } : {}),
    ...(guidance ? { guidance } : {}),
  };
}

function jobStoreSnapshot() {
  return JSON.stringify({ version: 1, nextJobId, queuedJobIds, jobs: [...jobs.values()] }, null, 2);
}

function persistJobStore() {
  const snapshot = `${jobStoreSnapshot()}\n`;
  jobStoreWrite = jobStoreWrite.catch(() => {}).then(async () => {
    await writeFile(jobStoreTemporaryFile, snapshot);
    await rename(jobStoreTemporaryFile, jobStoreFile);
  });
  return jobStoreWrite;
}

function persistJobStoreInBackground() {
  void persistJobStore().catch((error) => console.error(`Could not save Asset Forge queue: ${error.message}`));
}

async function queueJobs(kind, payloads) {
  const now = new Date().toISOString();
  const newJobs = payloads.map((payload) => ({
    id: String(nextJobId++),
    kind,
    name: payload.name.trim(),
    guidance: typeof payload.guidance === 'string' && payload.guidance.trim() ? payload.guidance.trim() : undefined,
    animationState: payload.animationState,
    animationPoseId: payload.animationPoseId,
    animationPoseLabel: payload.animationPoseLabel,
    animationPoseInstruction: payload.animationPoseInstruction,
    status: 'queued',
    stage: 'Waiting for the previous job…',
    step: 0,
    totalSteps: 4,
    createdAt: now,
    updatedAt: now,
    payload,
  }));
  for (const job of newJobs) {
    jobs.set(job.id, job);
    queuedJobIds.push(job.id);
  }
  await persistJobStore();
  void processQueue();
  return newJobs.map(publicJob);
}

function updateJob(job, changes) {
  Object.assign(job, changes, { updatedAt: new Date().toISOString() });
  persistJobStoreInBackground();
}

async function processQueue() {
  if (runningJob) return;
  runningJob = true;
  try {
    while (queuedJobIds.length > 0) {
      const job = jobs.get(queuedJobIds.shift());
      if (!job) continue;
      updateJob(job, { status: 'running', stage: 'Preparing artwork job…', step: 0, phase: 'preparing', startedAt: new Date().toISOString(), stageStartedAt: new Date().toISOString() });
      try {
        const reportProgress = (stage, step, phase) => updateJob(job, { stage, step, phase, stageStartedAt: new Date().toISOString(), lastActivityAt: undefined });
        const reportActivity = () => updateJob(job, { lastActivityAt: new Date().toISOString() });
        const result = await forgeAsset(job.payload, reportProgress, reportActivity);
        await recordArtwork(result, job.name, job.guidance);
        updateJob(job, { status: 'complete', stage: 'PNG saved.', result, finishedAt: new Date().toISOString() });
      } catch (error) {
        updateJob(job, { status: 'failed', stage: 'Job failed.', error: error instanceof Error ? error.message : 'Asset generation failed.', finishedAt: new Date().toISOString() });
      }
    }
  } finally {
    runningJob = false;
  }
}

async function loadPersistedJobs() {
  let store;
  try {
    store = JSON.parse(await readFile(jobStoreFile, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn(`Ignoring invalid Asset Forge queue: ${error.message}`);
    return;
  }
  if (!store || !Array.isArray(store.jobs)) return;

  const recoveredIds = new Set();
  for (const savedJob of store.jobs) {
    try {
      if (savedJob?.kind !== 'forge' || !/^[0-9]+$/.test(savedJob.id ?? '') || !savedJob.payload) continue;
      const name = String(savedJob.payload.name ?? savedJob.name ?? '').trim();
      const assetName = assetFileName(name);
      const folder = selectedOutputFolder(savedJob.payload.outputDirectory);
      artworkStyle(savedJob.payload.style ?? projectConfig.styles[0].id);
      const status = ['queued', 'running', 'complete', 'failed'].includes(savedJob.status) ? savedJob.status : 'failed';
      const job = {
        ...savedJob,
        id: String(savedJob.id),
        name,
        guidance: typeof savedJob.payload.guidance === 'string' && savedJob.payload.guidance.trim() ? savedJob.payload.guidance.trim() : undefined,
        animationState: savedJob.payload.animationState,
        animationPoseId: savedJob.payload.animationPoseId,
        animationPoseLabel: savedJob.payload.animationPoseLabel,
        animationPoseInstruction: savedJob.payload.animationPoseInstruction,
        status,
        totalSteps: 4,
        payload: { ...savedJob.payload, name },
      };
      if (status === 'running') {
        // An overwrite job can have a valid older PNG at its destination.
        // Treating that file as proof of completion after a restart silently
        // loses the newly requested generation, so always resume the job.
        job.status = 'queued';
        job.stage = 'Resuming after a local Forge restart…';
        job.step = 0;
        job.phase = 'preparing';
        delete job.error;
        delete job.startedAt;
      }
      jobs.set(job.id, job);
      if (job.status === 'queued') recoveredIds.add(job.id);
      nextJobId = Math.max(nextJobId, Number(job.id) + 1);
    } catch { /* Ignore individual corrupt or incompatible saved jobs. */ }
  }
  for (const id of store.queuedJobIds ?? []) {
    if (recoveredIds.delete(id)) queuedJobIds.push(id);
  }
  queuedJobIds.push(...[...recoveredIds].sort((left, right) => Number(left) - Number(right)));
  await persistJobStore();
}

function allPublicJobs() {
  return [...jobs.values()].sort((left, right) => Number(right.id) - Number(left.id)).map(publicJob);
}

async function clearFinishedJobs() {
  let removed = 0;
  for (const [id, job] of jobs) {
    if (!['complete', 'failed'].includes(job.status)) continue;
    jobs.delete(id);
    removed += 1;
  }
  await persistJobStore();
  return removed;
}

async function loadArtworkHistory() {
  try {
    const history = JSON.parse(await readFile(historyFile, 'utf8'));
    return Array.isArray(history) ? history.filter((entry) => entry && typeof entry === 'object') : [];
  } catch (error) {
    if (error?.code === 'ENOENT') await writeFile(historyFile, '[]\n');
    return [];
  }
}

async function recordArtwork(result, name, guidance) {
  const history = await loadArtworkHistory();
  // Keep history portable between a host run and the Docker workspace mount.
  // Older records contain an absolute host path, which cannot exist inside the
  // container, so folderId + assetName are the canonical identity instead.
  const record = { name, ...(guidance ? { guidance } : {}), assetName: result.assetName, folderId: result.folderId, pngPath: relative(workspaceDirectory, result.pngPath), style: result.style, model: result.model, animationState: result.animationState, animationPoseId: result.animationPoseId, animationPoseLabel: result.animationPoseLabel, animationPoseInstruction: result.animationPoseInstruction, transparencyMethod: result.transparencyMethod ?? 'white-key', transparencyVersion: result.transparencyVersion ?? PNG_TRANSPARENCY_VERSION, createdAt: new Date().toISOString() };
  await writeFile(historyFile, `${JSON.stringify([record, ...history.filter((entry) => entry.folderId !== record.folderId || entry.assetName !== record.assetName)], null, 2)}\n`);
}

function artworkFilePath(folder, assetName) {
  return resolve(workspaceDirectory, folder.path, `${assetName}.png`);
}

function publicArtwork({ folder, assetName, name = assetName, guidance, pngPath, style = projectConfig.styles[0].id, model = defaultModel, animationState, animationPoseId, animationPoseLabel, animationPoseInstruction, createdAt, origin }) {
  return {
    id: `${folder.id}:${assetName}`,
    name,
    guidance,
    assetName,
    pngPath,
    folderId: folder.id,
    assetType: folder.label,
    outputDirectory: folder.path,
    style,
    model,
    animationState,
    animationPoseId,
    animationPoseLabel,
    animationPoseInstruction,
    createdAt,
    origin,
    previewUrl: `/api/artwork/${encodeURIComponent(folder.id)}/${encodeURIComponent(assetName)}/preview.png`,
  };
}

async function generatedArtwork() {
  const items = new Map();
  for (const entry of await loadArtworkHistory()) {
    const folder = projectConfig.outputFolders.find((candidate) => candidate.id === entry.folderId);
    if (!folder || !assetNamePattern.test(entry.assetName ?? '') || !projectConfig.styles.some((style) => style.id === (entry.style ?? projectConfig.styles[0].id))) continue;
    try {
      const pngPath = artworkFilePath(folder, entry.assetName);
      await access(pngPath, constants.R_OK);
      items.set(`${folder.id}:${entry.assetName}`, publicArtwork({ ...entry, folder, pngPath, origin: 'recorded' }));
    } catch { /* Omit moved or removed assets. */ }
  }
  // History is supplemental metadata, not the catalogue of record. This also
  // recovers artwork after a project clone, a cleared history file, or a move
  // between a host process and a Docker volume.
  for (const folder of projectConfig.outputFolders) {
    try {
      const entries = await readdir(resolve(workspaceDirectory, folder.path), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.png')) continue;
        const assetName = entry.name.slice(0, -4);
        const id = `${folder.id}:${assetName}`;
        if (!assetNamePattern.test(assetName) || items.has(id)) continue;
        const pngPath = artworkFilePath(folder, assetName);
        const details = await stat(pngPath);
        items.set(id, publicArtwork({ folder, assetName, pngPath, createdAt: details.mtime.toISOString(), origin: 'discovered' }));
      }
    } catch { /* Missing configured folders do not prevent other art loading. */ }
  }
  return [...items.values()].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}

async function deleteRecordedArtwork(folderId, assetName) {
  const folder = projectConfig.outputFolders.find((candidate) => candidate.id === folderId);
  if (!folder || !assetNamePattern.test(assetName)) throw new Error('Recorded artwork was not found.');
  const history = await loadArtworkHistory();
  const record = history.find((entry) => entry.folderId === folderId && entry.assetName === assetName);
  if (!record) throw new Error('Only artwork recorded by Forge can be deleted here.');

  const pngPath = artworkFilePath(folder, assetName);
  await access(resolve(workspaceDirectory, folder.path), constants.W_OK);
  await access(pngPath, constants.F_OK);
  await unlink(pngPath);
  await writeFile(historyFile, `${JSON.stringify(history.filter((entry) => entry !== record), null, 2)}\n`);
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(await readFile(uiFile));
      return;
    }
    if (request.method === 'GET' && request.url === '/api/jobs') {
      json(response, 200, { jobs: allPublicJobs() });
      return;
    }
    const rerunJobMatch = request.method === 'POST' && request.url?.match(/^\/api\/jobs\/([0-9]+)\/rerun$/);
    if (rerunJobMatch) {
      const job = jobs.get(rerunJobMatch[1]);
      if (!job || job.kind !== 'forge' || job.status !== 'failed' || !job.payload) throw new Error('Only a failed artwork job can be rerun.');
      const folder = selectedOutputFolder(job.payload.outputDirectory);
      artworkStyle(job.payload.style ?? projectConfig.styles[0].id);
      assetFileName(job.payload.name);
      const [rerun] = await queueJobs('forge', [{ ...job.payload, outputDirectory: folder.path }]);
      json(response, 202, { job: rerun });
      return;
    }
    if (request.method === 'DELETE' && request.url === '/api/jobs/completed') {
      json(response, 200, { removed: await clearFinishedJobs() });
      return;
    }
    if (request.method === 'GET' && request.url === '/api/config') {
      json(response, 200, { ...projectConfig, models: fluxModels, summonAnimationStates });
      return;
    }
    if (request.method === 'GET' && request.url === '/api/artwork') {
      json(response, 200, { artwork: await generatedArtwork() });
      return;
    }
    const summonPoseRegenerateMatch = request.method === 'POST' && request.url?.match(/^\/api\/summons\/([a-z0-9-]+)\/([a-z0-9-]+)\/animation-poses\/([a-z0-9-]+)\/regenerate$/);
    if (summonPoseRegenerateMatch) {
      const [, folderId, assetName, stateId] = summonPoseRegenerateMatch;
      const requestPayload = await requestBody(request);
      const folder = projectConfig.outputFolders.find((candidate) => candidate.id === folderId);
      if (!folder || folder.id !== 'summons') throw new Error('Animation poses can only be regenerated for recorded summon artwork.');
      const record = (await loadArtworkHistory()).find((entry) => entry.folderId === folderId && entry.assetName === assetName && !entry.animationState);
      if (!record) throw new Error('The original recorded summon artwork was not found.');
      const selectedPose = summonAnimationPose(stateId, requestPayload.pose?.presetId, requestPayload.pose?.instruction);
      const style = record.style ?? projectConfig.styles[0].id;
      artworkStyle(style);
      const [job] = await queueJobs('forge', [{
        name: `${record.name} ${selectedPose.state.label}`,
        subjectName: record.guidance ? `${record.name} (${record.guidance})` : record.name,
        ...(record.guidance ? { guidance: record.guidance } : {}),
        outputDirectory: folder.path,
        style,
        model: qwenImageEditModel,
        animationState: selectedPose.state.id,
        animationPoseId: selectedPose.pose.id,
        animationPoseLabel: selectedPose.pose.label,
        animationPoseInstruction: selectedPose.instruction,
        referenceImagePath: artworkFilePath(folder, assetName),
        overwrite: true,
      }]);
      json(response, 202, { job, engine: 'qwen' });
      return;
    }
    const summonAnimationMatch = request.method === 'POST' && request.url?.match(/^\/api\/summons\/([a-z0-9-]+)\/([a-z0-9-]+)\/animation-poses$/);
    if (summonAnimationMatch) {
      const [folderId, assetName] = summonAnimationMatch.slice(1);
      const requestPayload = await requestBody(request);
      if (!requestPayload.poses || typeof requestPayload.poses !== 'object' || Array.isArray(requestPayload.poses)) throw new Error('Choose a pose instruction for charge, attack, and exit.');
      const folder = projectConfig.outputFolders.find((candidate) => candidate.id === folderId);
      if (!folder || folder.id !== 'summons') throw new Error('Animation poses can only be created for recorded summon artwork.');
      const record = (await loadArtworkHistory()).find((entry) => entry.folderId === folderId && entry.assetName === assetName && !entry.animationState);
      if (!record) throw new Error('The original recorded summon artwork was not found.');
      const style = record.style ?? projectConfig.styles[0].id;
      artworkStyle(style);
      const payloads = summonAnimationStates.map((state) => {
        const selection = requestPayload.poses[state.id];
        const selectedPose = summonAnimationPose(state.id, selection?.presetId, selection?.instruction);
        return {
          name: `${record.name} ${state.label}`,
          subjectName: record.guidance ? `${record.name} (${record.guidance})` : record.name,
          ...(record.guidance ? { guidance: record.guidance } : {}),
          outputDirectory: folder.path,
          style,
          model: qwenImageEditModel,
          animationState: state.id,
          animationPoseId: selectedPose.pose.id,
          animationPoseLabel: selectedPose.pose.label,
          animationPoseInstruction: selectedPose.instruction,
          referenceImagePath: artworkFilePath(folder, assetName),
          overwrite: true,
        };
      });
      const queuedJobs = await queueJobs('forge', payloads);
      json(response, 202, { jobs: queuedJobs, states: summonAnimationStates.map((state) => state.id), engine: 'qwen' });
      return;
    }
    const deleteArtworkMatch = request.method === 'DELETE' && request.url?.match(/^\/api\/artwork\/([a-z0-9-]+)\/([a-z0-9-]+)$/);
    if (deleteArtworkMatch) {
      const payload = await requestBody(request);
      if (payload.confirmed !== true) throw new Error('Confirm deletion before removing generated artwork.');
      await deleteRecordedArtwork(deleteArtworkMatch[1], deleteArtworkMatch[2]);
      json(response, 200, { deleted: true });
      return;
    }
    if (request.method === 'POST' && request.url === '/api/forge') {
      const payload = await requestBody(request);
      const entries = artworkEntries(payload.name);
      selectedOutputFolder(payload.outputDirectory);
      artworkStyle(payload.style ?? projectConfig.styles[0].id);
      if (payload.model !== undefined && !isSupportedModel(payload.model)) throw new Error('Choose a supported image model.');
      if (payload.animationState) summonAnimationState(payload.animationState);
      const queuedJobs = await queueJobs('forge', entries.map(({ name, guidance, subjectName }) => ({ ...payload, name, ...(guidance ? { guidance } : {}), ...(subjectName ? { subjectName } : {}) })));
      json(response, 202, { jobs: queuedJobs });
      return;
    }
    const previewMatch = request.method === 'GET' && request.url?.match(/^\/api\/jobs\/([0-9]+)\/preview\.png$/);
    if (previewMatch) {
      const job = jobs.get(previewMatch[1]);
      const pngPath = job?.status === 'complete' && job.kind === 'forge' ? job.result?.pngPath : undefined;
      if (!pngPath) {
        json(response, 404, { error: 'PNG preview is not available yet.' });
        return;
      }
      const png = await readFile(pngPath);
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(png);
      return;
    }
    const artworkPreviewMatch = request.method === 'GET' && request.url?.match(/^\/api\/artwork\/([a-z0-9-]+)\/([a-z0-9-]+)\/preview\.png$/);
    if (artworkPreviewMatch) {
      const folder = projectConfig.outputFolders.find((candidate) => candidate.id === artworkPreviewMatch[1]);
      if (!folder) {
        json(response, 404, { error: 'Artwork folder was not found.' });
        return;
      }
      const pngPath = artworkFilePath(folder, artworkPreviewMatch[2]);
      const png = await readFile(pngPath);
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(png);
      return;
    }
    json(response, 404, { error: 'Not found.' });
  } catch (error) {
    if (response.headersSent || response.writableEnded) {
      response.destroy();
      return;
    }
    json(response, 400, { error: error instanceof Error ? error.message : 'Asset generation failed.' });
  }
});

await loadPersistedJobs();
void processQueue();

server.listen(port, host, () => {
  console.log(`Asset Forge is ready at http://${host}:${port}`);
  console.log('Press Ctrl+C to stop it.');
});

if (host === '127.0.0.1' && !qwenHostApi) {
  const bridgeConfig = await readFile(qwenBridgeKeyFile, 'utf8').then(text => text.trim()).catch(error => {
    if (error.code !== 'ENOENT') console.error('Qwen bridge key unavailable:', error.message);
    return '';
  });
  if (/^[a-f0-9]{64}$/.test(bridgeConfig)) {
    const qwenBridge = createServer(async (request, response) => {
      const key = Buffer.from(String(request.headers['x-asset-forge-qwen'] ?? ''));
      if (request.method !== 'POST' || request.url !== qwenBridgePath || request.headers.origin ||
          key.length !== 64 || !timingSafeEqual(key, Buffer.from(bridgeConfig))) {
        json(response, 404, { error: 'Not found.' });
        return;
      }
      try {
        const payload = await requestBody(request, qwenBridgeBodyLimit);
        if (typeof payload?.prompt !== 'string' || !payload.prompt.trim() || payload.prompt.length > 32_000 ||
            typeof payload.image !== 'string') throw new Error('Qwen requires a prompt and reference PNG.');
        const reference = Buffer.from(payload.image, 'base64');
        if (!reference.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
          throw new Error('Qwen reference must be a PNG.');
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        // JSON allows leading whitespace, so keep the connection active while Metal runs.
        response.write('\n');
        const heartbeat = setInterval(() => response.write('\n'), 15000);
        const clearHeartbeat = () => clearInterval(heartbeat);
        response.once('close', clearHeartbeat);
        try {
          const png = await runNativeQwen(payload.prompt, reference);
          if (!response.destroyed) response.end(JSON.stringify({ image: png.toString('base64') }));
        } catch (error) {
          if (!response.destroyed) response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Qwen generation failed.' }));
        } finally {
          clearHeartbeat();
        }
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : 'Qwen generation failed.' });
      }
    });
    qwenBridge.on('error', error => console.error('Qwen bridge could not start:', error.message));
    qwenBridge.listen(4178, '192.168.1.89');
  }
}
