import { PNG } from 'pngjs';

export const PNG_TRANSPARENCY_VERSION = 6;
export const PNG_CHROMA_KEY_VERSION = 1;

const MAGENTA_KEY = Object.freeze({ red: 255, green: 0, blue: 255 });

function isEdgeMattePixel({ data }, pixel) {
  const offset = pixel * 4;
  const alpha = data[offset + 3];
  if (alpha === 0) return true;
  const red = data[offset];
  const green = data[offset + 1];
  const blue = data[offset + 2];
  const lightest = Math.max(red, green, blue);
  const darkest = Math.min(red, green, blue);
  // Flux anti-aliases an opaque white canvas into a light, almost-neutral halo.
  // Its final fringe can be medium grey (for example #B7B9BA), so key that
  // neutral outer-edge matte while leaving coloured fire and dark outlines intact.
  return darkest >= 150 && lightest - darkest <= 45;
}

function isWhiteBackdropIsland({ data }, pixel) {
  const offset = pixel * 4;
  if (data[offset + 3] === 0) return false;
  const red = data[offset];
  const green = data[offset + 1];
  const blue = data[offset + 2];
  // Flux often produces a slightly warm white canvas (for example #FAFCE9),
  // so this intentionally keys light, low-saturation backdrop pixels rather
  // than only exact neutral white.
  return Math.min(red, green, blue) >= 210 && Math.max(red, green, blue) - Math.min(red, green, blue) <= 48;
}

function isLightExteriorFringe({ data }, pixel) {
  const offset = pixel * 4;
  if (data[offset + 3] === 0) return false;
  const red = data[offset];
  const green = data[offset + 1];
  const blue = data[offset + 2];
  const lightest = Math.max(red, green, blue);
  const darkest = Math.min(red, green, blue);
  return (red + green + blue) / 3 >= 150 && lightest - darkest <= 90;
}

/** Removes white backdrop islands anywhere, then strips the light anti-aliasing matte from the outer edge. */
export function makeWhiteBackgroundTransparent(pngData) {
  let image;
  try {
    image = PNG.sync.read(pngData);
  } catch (error) {
    throw new Error(`Flux returned an unreadable PNG: ${error.message}`);
  }
  const { width, height, data } = image;
  const visited = new Uint8Array(width * height);
  const pending = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  let removedPixels = 0;
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (!isWhiteBackdropIsland(image, pixel)) continue;
    data[pixel * 4 + 3] = 0;
    removedPixels += 1;
  }
  const add = (pixel) => {
    if (visited[pixel] || !isEdgeMattePixel(image, pixel)) return;
    visited[pixel] = 1;
    pending[tail++] = pixel;
  };

  for (let x = 0; x < width; x += 1) { add(x); add((height - 1) * width + x); }
  for (let y = 1; y < height - 1; y += 1) { add(y * width); add(y * width + width - 1); }
  while (head < tail) {
    const pixel = pending[head++];
    const offset = pixel * 4;
    if (data[offset + 3] !== 0) {
      data[offset + 3] = 0;
      removedPixels += 1;
    }
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    for (let yOffset = -1; yOffset <= 1; yOffset += 1) {
      for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
        if (xOffset === 0 && yOffset === 0) continue;
        const nextX = x + xOffset;
        const nextY = y + yOffset;
        if (nextX >= 0 && nextX < width && nextY >= 0 && nextY < height) add(nextY * width + nextX);
      }
    }
  }
  // Trim one remaining light pixel from the exterior only. This removes the
  // warm outline left by Flux's opaque-canvas anti-aliasing without eroding
  // interior details or the darker graphic outline behind it.
  const exteriorFringe = new Set();
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    if (!visited[pixel]) continue;
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    for (let yOffset = -1; yOffset <= 1; yOffset += 1) {
      for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
        if (xOffset === 0 && yOffset === 0) continue;
        const nextX = x + xOffset;
        const nextY = y + yOffset;
        if (nextX >= 0 && nextX < width && nextY >= 0 && nextY < height) {
          const neighbour = nextY * width + nextX;
          if (isLightExteriorFringe(image, neighbour)) exteriorFringe.add(neighbour);
        }
      }
    }
  }
  for (const pixel of exteriorFringe) {
    data[pixel * 4 + 3] = 0;
    removedPixels += 1;
  }
  return { pngData: PNG.sync.write(image), removedPixels };
}

/**
 * Removes the deliberately reserved magenta canvas used by new Forge artwork.
 * The prompt prohibits pink/magenta in the subject, so keying every matching
 * pixel also clears canvas islands inside open silhouettes such as wings.
 */
export function makeMagentaBackgroundTransparent(pngData) {
  let image;
  try {
    image = PNG.sync.read(pngData);
  } catch (error) {
    throw new Error(`Flux returned an unreadable PNG: ${error.message}`);
  }

  let removedPixels = 0;
  const { data } = image;
  for (let offset = 0; offset < data.length; offset += 4) {
    const red = data[offset];
    const green = data[offset + 1];
    const blue = data[offset + 2];
    const magentaStrength = (red + blue) / 2 - green;
    const magentaBalance = Math.abs(red - blue);
    // This covers the exact #FF00FF canvas plus Flux's anti-aliased pink
    // pixels. It deliberately does not target whites, greys, or yellows.
    const isReservedCanvas = red >= 80
      && blue >= 80
      && green <= 180
      && magentaStrength >= 65
      && magentaBalance <= 110;
    if (isReservedCanvas && data[offset + 3] !== 0) {
      data[offset + 3] = 0;
      removedPixels += 1;
    }
  }

  // Flux sometimes paints a dark-purple anti-aliasing stroke immediately
  // inside the key canvas. It is not close enough to #FF00FF to key away, but
  // leaving it produces a visible pink rim on dark game backgrounds. Recolour
  // only pixels touching transparency, preserving red/orange artwork and all
  // interior details while keeping the silhouette smooth.
  const { width, height } = image;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const offset = (y * width + x) * 4;
      if (data[offset + 3] === 0) continue;
      let touchesCanvas = false;
      for (let yOffset = -1; yOffset <= 1; yOffset += 1) {
        for (let xOffset = -1; xOffset <= 1; xOffset += 1) {
          if (data[((y + yOffset) * width + x + xOffset) * 4 + 3] === 0) touchesCanvas = true;
        }
      }
      if (!touchesCanvas) continue;
      const red = data[offset];
      const green = data[offset + 1];
      const blue = data[offset + 2];
      const isPurpleFringe = red >= 40
        && red - green >= 25
        && blue - green >= 4
        && blue / red >= 0.12;
      if (!isPurpleFringe) continue;
      const brightness = (red + green + blue) / 3;
      data[offset] = Math.min(22, Math.round(brightness * 0.18));
      data[offset + 1] = Math.min(18, Math.round(brightness * 0.12));
      data[offset + 2] = Math.min(26, Math.round(brightness * 0.22));
    }
  }
  return { pngData: PNG.sync.write(image), removedPixels };
}

export const MAGENTA_KEY_BACKGROUND_DESCRIPTION = `plain, solid, opaque hot magenta (${MAGENTA_KEY.red}, ${MAGENTA_KEY.green}, ${MAGENTA_KEY.blue}; #FF00FF)`;
