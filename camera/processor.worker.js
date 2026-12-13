// Off-main-thread image processing pipeline.
// Primary path uses OffscreenCanvas for full crop + Enhance + filter + resize + JPEG encode.
// Fallback path runs pixel Enhance + filter on transferred ArrayBuffers when OffscreenCanvas is absent.

const HAS_OFFSCREEN = typeof OffscreenCanvas !== 'undefined' && (() => {
  try {
    return !!new OffscreenCanvas(1, 1).getContext('2d');
  } catch {
    return false;
  }
})();

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function computeCoverCrop(srcW, srcH, targetAspect, digitalZoom) {
  const srcAspect = srcW / srcH;
  let baseW, baseH;
  if (srcAspect > targetAspect) {
    baseH = srcH;
    baseW = srcH * targetAspect;
  } else {
    baseW = srcW;
    baseH = srcW / targetAspect;
  }
  const z = Math.max(1, digitalZoom || 1);
  const sw = Math.max(1, Math.min(srcW, Math.round(baseW / z)));
  const sh = Math.max(1, Math.min(srcH, Math.round(baseH / z)));
  const sx = Math.max(0, Math.round((srcW - sw) / 2));
  const sy = Math.max(0, Math.round((srcH - sh) / 2));
  return { sx, sy, sw, sh };
}

function computeTargetSize(w, h, maxEdge) {
  const longEdge = Math.max(w, h);
  if (longEdge <= maxEdge) return { width: w, height: h, scaled: false };
  const scale = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    scaled: true
  };
}

// Gentle, natural Enhance pass:
// 1. Soft auto-levels (0.5%-99.5% percentiles, clamped shift so dark/bright scenes stay honest)
// 2. Mild S-curve midtone contrast (monotonic LUT)
// 3. Subtle +8% saturation lift (only when scene has color)
// 4. Light luminance-only 3x3 unsharp mask with noise coring
function applyEnhance(data, width, height) {
  const totalPixels = width * height;
  if (totalPixels < 4) return;

  // Step 1: Luminance histogram & color presence check
  const hist = new Uint32Array(256);
  const stride = totalPixels > 2000000 ? 4 : 1;
  let sampled = 0;
  let chromaSum = 0;

  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
    hist[y]++;
    chromaSum += Math.abs(r - g) + Math.abs(g - b);
    sampled++;
  }

  let lowCount = 0;
  let pLow = 0;
  const lowTarget = sampled * 0.005;
  while (pLow < 255 && lowCount + hist[pLow] < lowTarget) {
    lowCount += hist[pLow];
    pLow++;
  }

  let highCount = 0;
  let pHigh = 255;
  const highTarget = sampled * 0.005;
  while (pHigh > 0 && highCount + hist[pHigh] < highTarget) {
    highCount += hist[pHigh];
    pHigh--;
  }

  // Blend gently so night scenes keep dark blacks and hazy shots clear up naturally
  let lowCut = 0;
  let highCut = 255;
  if (pHigh - pLow >= 32) {
    lowCut = Math.min(pLow, 36) * 0.55;
    highCut = 255 - Math.min(255 - pHigh, 36) * 0.55;
  }
  const rangeScale = 255 / Math.max(1, highCut - lowCut);

  // Step 2: Monotonic S-curve LUT (gentle contrast + endpoint rolloff)
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const leveled = clampByte((v - lowCut) * rangeScale);
    const u = leveled / 255;
    const curved = u - 0.022 * Math.sin(2 * Math.PI * u);
    lut[v] = Math.round(clampByte(curved * 255));
  }

  const satBoost = (chromaSum / Math.max(1, sampled)) > 4 ? 1.08 : 1.0;

  // Apply LUT + saturation lift and capture luminance plane for unsharp mask
  const lum = new Uint8Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    const i = p * 4;
    let r = lut[data[i]];
    let g = lut[data[i + 1]];
    let b = lut[data[i + 2]];

    if (satBoost !== 1.0) {
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = clampByte(l + (r - l) * satBoost);
      g = clampByte(l + (g - l) * satBoost);
      b = clampByte(l + (b - l) * satBoost);
    }

    data[i] = Math.round(r);
    data[i + 1] = Math.round(g);
    data[i + 2] = Math.round(b);
    lum[p] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
  }

  // Step 3: Light 3x3 luminance unsharp mask (noise cored)
  const amount = 0.45;
  const threshold = 3;
  const maxDelta = 14;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const blur = (
        lum[idx - width - 1] + 2 * lum[idx - width] + lum[idx - width + 1] +
        2 * lum[idx - 1]     + 4 * lum[idx]         + 2 * lum[idx + 1] +
        lum[idx + width - 1] + 2 * lum[idx + width] + lum[idx + width + 1]
      ) >> 4;
      const diff = lum[idx] - blur;
      if (diff <= threshold && diff >= -threshold) continue;
      let delta = diff * amount;
      if (delta > maxDelta) delta = maxDelta;
      else if (delta < -maxDelta) delta = -maxDelta;

      const i = idx * 4;
      data[i] = Math.round(clampByte(data[i] + delta));
      data[i + 1] = Math.round(clampByte(data[i + 1] + delta));
      data[i + 2] = Math.round(clampByte(data[i + 2] + delta));
    }
  }
}

// Matches CSS filter chain exactly: saturate() contrast() brightness() sepia()
// Clamping after each stage matches browser Filter Effects Level 1 spec.
function applyFilter(data, f) {
  const s = f.saturate;
  const c = f.contrast;
  const br = f.brightness;
  const p = f.sepia;
  if (s === 1 && c === 1 && br === 1 && p === 0) return;

  for (let i = 0; i < data.length; i += 4) {
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];

    if (s !== 1) {
      const l = 0.213 * r + 0.715 * g + 0.072 * b;
      r = clampByte(l + (r - l) * s);
      g = clampByte(l + (g - l) * s);
      b = clampByte(l + (b - l) * s);
    }

    if (c !== 1) {
      r = clampByte((r - 127.5) * c + 127.5);
      g = clampByte((g - 127.5) * c + 127.5);
      b = clampByte((b - 127.5) * c + 127.5);
    }

    if (br !== 1) {
      r = clampByte(r * br);
      g = clampByte(g * br);
      b = clampByte(b * br);
    }

    if (p !== 0) {
      const nr = clampByte(r + p * ((0.393 * r + 0.769 * g + 0.189 * b) - r));
      const ng = clampByte(g + p * ((0.349 * r + 0.686 * g + 0.168 * b) - g));
      const nb = clampByte(b + p * ((0.272 * r + 0.534 * g + 0.131 * b) - b));
      r = nr;
      g = ng;
      b = nb;
    }

    data[i] = Math.round(r);
    data[i + 1] = Math.round(g);
    data[i + 2] = Math.round(b);
  }
}

async function decodeBlobBitmap(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    return await createImageBitmap(blob);
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'probe') {
      self.postMessage({ type: 'probe', offscreen: HAS_OFFSCREEN });
      return;
    }

    if (msg.type === 'process-pixels') {
      const data = new Uint8ClampedArray(msg.buffer);
      if (msg.enhance) applyEnhance(data, msg.width, msg.height);
      applyFilter(data, msg.filter);
      self.postMessage({
        id: msg.id,
        ok: true,
        type: 'pixels',
        buffer: data.buffer,
        width: msg.width,
        height: msg.height
      }, [data.buffer]);
      return;
    }

    if (msg.type === 'process-full' && HAS_OFFSCREEN) {
      let srcCanvas;
      let width, height;

      if (msg.blob) {
        const bitmap = await decodeBlobBitmap(msg.blob);
        const crop = computeCoverCrop(bitmap.width, bitmap.height, msg.targetAspect, msg.digitalZoom);
        width = crop.sw;
        height = crop.sh;
        srcCanvas = new OffscreenCanvas(width, height);
        const ctx = srcCanvas.getContext('2d');
        if (msg.mirror) {
          ctx.translate(width, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
        bitmap.close();
      } else {
        width = msg.width;
        height = msg.height;
        srcCanvas = new OffscreenCanvas(width, height);
        const ctx = srcCanvas.getContext('2d');
        const imgData = new ImageData(new Uint8ClampedArray(msg.buffer), width, height);
        ctx.putImageData(imgData, 0, 0);
      }

      const ctx = srcCanvas.getContext('2d');
      const needsPixelPass = msg.enhance ||
        msg.filter.saturate !== 1 ||
        msg.filter.contrast !== 1 ||
        msg.filter.brightness !== 1 ||
        msg.filter.sepia !== 0;

      if (needsPixelPass) {
        const imgData = ctx.getImageData(0, 0, width, height);
        if (msg.enhance) applyEnhance(imgData.data, width, height);
        applyFilter(imgData.data, msg.filter);
        ctx.putImageData(imgData, 0, 0);
      }

      const originalBlob = await srcCanvas.convertToBlob({
        type: 'image/jpeg',
        quality: msg.image.originalQuality
      });

      const dispSpec = computeTargetSize(width, height, msg.image.displayMaxEdge);
      let displayBlob = originalBlob;
      let dispCanvas = null;
      if (dispSpec.scaled) {
        dispCanvas = new OffscreenCanvas(dispSpec.width, dispSpec.height);
        const dctx = dispCanvas.getContext('2d');
        dctx.imageSmoothingEnabled = true;
        dctx.imageSmoothingQuality = 'high';
        dctx.drawImage(srcCanvas, 0, 0, dispSpec.width, dispSpec.height);
        displayBlob = await dispCanvas.convertToBlob({
          type: 'image/jpeg',
          quality: msg.image.displayQuality
        });
      }

      const thumbSpec = computeTargetSize(width, height, msg.image.thumbMaxEdge);
      let thumbBlob = originalBlob;
      if (thumbSpec.scaled) {
        // Step down from display canvas when available for cleaner resampling
        const sourceForThumb = dispCanvas || srcCanvas;
        const thumbCanvas = new OffscreenCanvas(thumbSpec.width, thumbSpec.height);
        const tctx = thumbCanvas.getContext('2d');
        tctx.imageSmoothingEnabled = true;
        tctx.imageSmoothingQuality = 'high';
        tctx.drawImage(sourceForThumb, 0, 0, thumbSpec.width, thumbSpec.height);
        thumbBlob = await thumbCanvas.convertToBlob({
          type: 'image/jpeg',
          quality: msg.image.thumbQuality
        });
        thumbCanvas.width = 0;
        thumbCanvas.height = 0;
      }

      if (dispCanvas) {
        dispCanvas.width = 0;
        dispCanvas.height = 0;
      }
      srcCanvas.width = 0;
      srcCanvas.height = 0;

      self.postMessage({
        id: msg.id,
        ok: true,
        type: 'blobs',
        width,
        height,
        originalBlob,
        displayBlob,
        displayWidth: dispSpec.width,
        displayHeight: dispSpec.height,
        thumbBlob,
        thumbWidth: thumbSpec.width,
        thumbHeight: thumbSpec.height
      });
      return;
    }

    throw new Error('Unsupported worker operation');
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: String(err && err.message || err) });
  }
};
