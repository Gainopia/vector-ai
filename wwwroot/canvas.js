export function makeCanvas(width, height) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function canvasBlob(canvas, options) {
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob(options);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('The browser could not encode this image.')), options.type, options.quality);
  });
}

export function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function browserFonts(preferred = '') {
  return [...new Set([preferred, 'system-ui', 'Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Noto Sans Arabic', 'sans-serif', 'serif', 'monospace'].filter(Boolean))];
}

export function renderText(text, family, bold) {
  const font = `"${family.replace(/["\\]/g, '\\$&')}"`, probe = makeCanvas(1, 1).getContext('2d');
  probe.font = `${bold ? '700' : '400'} 100px ${font}, system-ui, sans-serif`;
  probe.direction = /[\u0590-\u08ff]/u.test(text) ? 'rtl' : 'ltr';
  probe.textAlign = 'left';
  const metrics = probe.measureText(text), ascent = metrics.actualBoundingBoxAscent || 80, descent = metrics.actualBoundingBoxDescent || 20;
  const factor = Math.min(1, 12000 / Math.max(1, metrics.width), 12000 / Math.max(1, ascent + descent));
  const size = 100 * factor, pad = Math.ceil(size * 0.12), baseline = Math.ceil(ascent * factor) + pad;
  const width = Math.max(1, Math.ceil(metrics.width * factor) + 2 * pad), height = Math.max(1, Math.ceil((ascent + descent) * factor) + 2 * pad);
  const canvas = makeCanvas(width, height), context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  context.font = `${bold ? '700' : '400'} ${size}px ${font}, system-ui, sans-serif`;
  context.direction = probe.direction;
  context.textAlign = 'left';
  context.textBaseline = 'alphabetic';
  context.fillStyle = '#000';
  context.fillText(text, pad, baseline);
  return { pixels: context.getImageData(0, 0, width, height).data, width, height, baseline, pad, factor };
}
