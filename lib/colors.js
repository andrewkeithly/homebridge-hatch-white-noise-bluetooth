/** HomeKit hue (0-360) and saturation (0-100) -> full-intensity RGB (0-255). */
export function hsToRgb(hue, saturation) {
  const h = (((Number(hue) % 360) + 360) % 360) / 60;
  const s = Math.max(0, Math.min(100, Number(saturation))) / 100;
  const c = s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = 1 - c;
  const [r, g, b] =
    h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

/** RGB (0-255) -> HomeKit hue (0-360) and saturation (0-100). Intensity is ignored. */
export function rgbToHs({ r, g, b }) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (max === 0 || delta === 0) {
    return { hue: 0, saturation: 0 };
  }
  let hue;
  if (max === r) {
    hue = ((g - b) / delta) % 6;
  } else if (max === g) {
    hue = (b - r) / delta + 2;
  } else {
    hue = (r - g) / delta + 4;
  }
  hue = Math.round(hue * 60);
  if (hue < 0) {
    hue += 360;
  }
  return { hue, saturation: Math.round((delta / max) * 100) };
}

/** 0-100% <-> 0-255 */
export const toByte = (percent) => Math.max(0, Math.min(255, Math.round((Number(percent) * 255) / 100)));
export const toPercent = (byte) => Math.max(0, Math.min(100, Math.round((Number(byte) * 100) / 255)));
