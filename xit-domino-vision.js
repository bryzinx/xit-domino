/* ==========================================================================
 * XIT DOMINÓ — xit-domino-vision.js
 * Visão computacional em JS puro sobre um quadro { data, width, height }
 * (ImageData ou equivalente). Sem DOM, sem rede, sem IA generativa.
 *
 * Pipeline:
 *  1. Tons de cinza + limiar de Otsu (com deslocamento de calibração).
 *  2. Componentes conexos das peças (claras sobre fundo escuro, ou o inverso
 *     quando tilePolarity === 'dark').
 *  3. Para cada componente plausível (área, preenchimento e proporção ~2:1),
 *     orientação e dimensões por momentos (PCA) e projeções.
 *  4. Contagem de pontos por metade: agrupamento dos pixels escuros dentro
 *     do retângulo da peça, ignorando a linha divisória e a borda.
 *
 * Honestidade: se a contagem passar do máximo do conjunto ou a forma for
 * duvidosa, a peça é devolvida com halves === null e confiança baixa —
 * nenhum número é inventado. Quem confirma é o usuário (recognition/app).
 *
 * Retorno:
 *  {
 *    width, height,
 *    tiles: [{ cx, cy, nx, ny, angle, L, W, dir:{x,y},
 *              endA:{x,y}, endB:{x,y}, halves:[a,b]|null, confidence }],
 *    unresolved: number,          // peças/componentes sem leitura confiável
 *    quality: { score, brightness, contrast, sharpness, hints:[string] }
 *  }
 * halves[0] é o valor do lado endA; halves[1], o do lado endB.
 * ========================================================================== */

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function toGray(frame) {
  const { data, width, height } = frame;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
    gray[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return gray;
}

function otsuThreshold(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let threshold = 127;
  for (let i = 0; i < 256; i += 1) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; threshold = i; }
  }
  return threshold;
}

function imageQuality(gray, width, height) {
  let sum = 0;
  let saturated = 0;
  for (let i = 0; i < gray.length; i += 1) {
    sum += gray[i];
    if (gray[i] >= 250) saturated += 1;
  }
  const mean = sum / gray.length;
  let varSum = 0;
  let gradSum = 0;
  let gradCount = 0;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const v = gray[y * width + x];
      varSum += (v - mean) * (v - mean);
      if (x + 2 < width) { gradSum += Math.abs(gray[y * width + x + 2] - v); gradCount += 1; }
      if (y + 2 < height) { gradSum += Math.abs(gray[(y + 2) * width + x] - v); gradCount += 1; }
    }
  }
  const samples = Math.ceil(width / 2) * Math.ceil(height / 2);
  const contrast = Math.sqrt(varSum / Math.max(1, samples));
  const sharpness = gradCount ? gradSum / gradCount : 0;
  const hints = [];
  if (mean < 55) hints.push('Pouca luz: aproxime uma luz ou abra a cortina.');
  if (saturated / gray.length > 0.18) hints.push('Muito reflexo/brilho: mude o ângulo do celular.');
  if (contrast < 28) hints.push('Contraste baixo entre peças e mesa: use uma superfície de cor diferente das peças.');
  if (sharpness < 3.5) hints.push('Imagem borrada ou sem peças visíveis: apoie o celular e aguarde o foco.');
  const score = clamp01(
    0.35 * clamp01(contrast / 70)
    + 0.35 * clamp01(sharpness / 14)
    + 0.3 * (1 - clamp01(Math.abs(mean - 128) / 128)),
  );
  return { score, brightness: mean / 255, contrast, sharpness, hints };
}

/**
 * Fechamento morfológico (dilatação + erosão com janela quadrada, via imagem
 * integral). Junta as duas metades separadas pela linha divisória e tapa os
 * furos dos pontos, sem mudar o tamanho final da peça.
 */
function closing(mask, width, height, r) {
  const integral = new Float64Array((width + 1) * (height + 1));
  const build = (src) => {
    integral.fill(0);
    for (let y = 0; y < height; y += 1) {
      let rowSum = 0;
      for (let x = 0; x < width; x += 1) {
        rowSum += src[y * width + x];
        integral[(y + 1) * (width + 1) + x + 1] = integral[y * (width + 1) + x + 1] + rowSum;
      }
    }
  };
  const windowSum = (x, y) => {
    const x0 = Math.max(0, x - r); const x1 = Math.min(width - 1, x + r);
    const y0 = Math.max(0, y - r); const y1 = Math.min(height - 1, y + r);
    const W = width + 1;
    return integral[(y1 + 1) * W + x1 + 1] - integral[y0 * W + x1 + 1]
      - integral[(y1 + 1) * W + x0] + integral[y0 * W + x0];
  };
  const dilated = new Uint8Array(width * height);
  build(mask);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) dilated[y * width + x] = windowSum(x, y) > 0 ? 1 : 0;
  }
  const out = new Uint8Array(width * height);
  build(dilated);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - r); const x1 = Math.min(width - 1, x + r);
      const y0 = Math.max(0, y - r); const y1 = Math.min(height - 1, y + r);
      out[y * width + x] = windowSum(x, y) >= (x1 - x0 + 1) * (y1 - y0 + 1) ? 1 : 0;
    }
  }
  return out;
}

/** Componentes conexos (4-vizinhos) sobre a máscara; devolve listas de índices. */
function connectedComponents(mask, width, height, minArea) {
  const visited = new Uint8Array(width * height);
  const components = [];
  const stack = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    const pixels = [];
    stack.length = 0;
    stack.push(start);
    visited[start] = 1;
    while (stack.length) {
      const idx = stack.pop();
      pixels.push(idx);
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x > 0 && mask[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; stack.push(idx - 1); }
      if (x < width - 1 && mask[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; stack.push(idx + 1); }
      if (y > 0 && mask[idx - width] && !visited[idx - width]) { visited[idx - width] = 1; stack.push(idx - width); }
      if (y < height - 1 && mask[idx + width] && !visited[idx + width]) { visited[idx + width] = 1; stack.push(idx + width); }
    }
    if (pixels.length >= minArea) components.push(pixels);
  }
  return components;
}

/** Geometria do componente: centro, eixo principal (PCA), L e W por projeção. */
function componentGeometry(pixels, width) {
  let sx = 0; let sy = 0;
  for (const idx of pixels) { sx += idx % width; sy += (idx / width) | 0; }
  const cx = sx / pixels.length;
  const cy = sy / pixels.length;
  let sxx = 0; let syy = 0; let sxy = 0;
  for (const idx of pixels) {
    const dx = (idx % width) - cx;
    const dy = ((idx / width) | 0) - cy;
    sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let dir = { x: Math.cos(theta), y: Math.sin(theta) };
  // direção canônica: endA fica à esquerda (ou acima, se vertical)
  if (dir.x < -0.001 || (Math.abs(dir.x) <= 0.001 && dir.y < 0)) dir = { x: -dir.x, y: -dir.y };
  const normal = { x: -dir.y, y: dir.x };
  let minU = Infinity; let maxU = -Infinity; let minV = Infinity; let maxV = -Infinity;
  for (const idx of pixels) {
    const dx = (idx % width) - cx;
    const dy = ((idx / width) | 0) - cy;
    const u = dx * dir.x + dy * dir.y;
    const v = dx * normal.x + dy * normal.y;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  let L = maxU - minU + 1;
  let W = maxV - minV + 1;
  let axis = dir;
  let uRange = [minU, maxU];
  let vRange = [minV, maxV];
  if (W > L) { // eixo principal caiu no lado curto: gira 90°
    const tmp = L; L = W; W = tmp;
    axis = normal;
    if (axis.x < -0.001 || (Math.abs(axis.x) <= 0.001 && axis.y < 0)) axis = { x: -axis.x, y: -axis.y };
    uRange = [minV, maxV];
    vRange = [minU, maxU];
  }
  // recentra usando os extremos projetados (mais fiel que o centroide com furos)
  const midU = (uRange[0] + uRange[1]) / 2;
  const midV = (vRange[0] + vRange[1]) / 2;
  const nrm = { x: -axis.y, y: axis.x };
  const center = {
    x: cx + axis.x * midU + nrm.x * midV,
    y: cy + axis.y * midU + nrm.y * midV,
  };
  return { cx: center.x, cy: center.y, dir: axis, L, W, angle: Math.atan2(axis.y, axis.x) };
}

/**
 * Conta pontos por metade dentro do retângulo orientado da peça.
 * pipMask: 1 onde o pixel tem a cor dos pontos (oposta à da peça).
 */
function countPips(pipMask, width, height, geom) {
  const { cx, cy, dir, L, W } = geom;
  const normal = { x: -dir.y, y: dir.x };
  const gw = Math.max(8, Math.round(L));
  const gh = Math.max(8, Math.round(W));
  const local = new Uint8Array(gw * gh);
  const marginU = L * 0.045;
  const marginV = W * 0.07;
  const divider = Math.max(1.5, L * 0.028);
  const radius = Math.hypot(L, W) / 2 + 2;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (!pipMask[y * width + x]) continue;
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * dir.x + dy * dir.y;
      const v = dx * normal.x + dy * normal.y;
      if (Math.abs(u) > L / 2 - marginU || Math.abs(v) > W / 2 - marginV) continue;
      if (Math.abs(u) < divider) continue; // linha divisória central
      const gx = Math.min(gw - 1, Math.max(0, Math.round(u + L / 2)));
      const gy = Math.min(gh - 1, Math.max(0, Math.round(v + W / 2)));
      local[gy * gw + gx] = 1;
    }
  }
  const blobs = connectedComponents(local, gw, gh, 2);
  const counts = [0, 0];
  const areas = [];
  for (const blob of blobs) {
    const area = blob.length;
    const rel = area / (L * W);
    if (rel < 0.0012 || rel > 0.09) continue; // ruído ou mancha grande demais
    let su = 0;
    for (const idx of blob) su += (idx % gw) - L / 2;
    const meanU = su / area;
    if (Math.abs(meanU) < divider) continue;
    counts[meanU < 0 ? 0 : 1] += 1;
    areas.push(area);
  }
  // regularidade: pontos de verdade têm tamanhos parecidos
  let regularity = 1;
  if (areas.length > 1) {
    const mean = areas.reduce((a, b) => a + b, 0) / areas.length;
    const dev = Math.sqrt(areas.reduce((a, b) => a + (b - mean) * (b - mean), 0) / areas.length);
    regularity = clamp01(1 - (mean ? dev / mean : 0));
  }
  return { counts, regularity, blobCount: areas.length };
}

/**
 * Analisa um quadro e devolve as peças detectadas.
 * @param {{data:Uint8ClampedArray,width:number,height:number}} frame
 * @param {{tilePolarity?:'light'|'dark',thresholdOffset?:number,tileWidth?:number,maxPip?:number}} [options]
 */
export function analyzeFrame(frame, options = {}) {
  const width = frame && frame.width ? frame.width : 0;
  const height = frame && frame.height ? frame.height : 0;
  if (!frame || !frame.data || width < 8 || height < 8) {
    return {
      width, height, tiles: [], unresolved: 0,
      quality: { score: 0, brightness: 0, contrast: 0, sharpness: 0, hints: ['Quadro inválido.'] },
    };
  }
  const maxPip = Number.isInteger(options.maxPip) ? options.maxPip : 6;
  const polarity = options.tilePolarity === 'dark' ? 'dark' : 'light';
  const offset = Number(options.thresholdOffset) || 0;
  const expectedW = Number(options.tileWidth) || 0;

  const gray = toGray(frame);
  const quality = imageQuality(gray, width, height);
  const threshold = Math.max(5, Math.min(250, otsuThreshold(gray) + offset));

  const tileMask = new Uint8Array(width * height);
  const pipMask = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i += 1) {
    const isBright = gray[i] > threshold;
    const isTile = polarity === 'light' ? isBright : !isBright;
    tileMask[i] = isTile ? 1 : 0;
    pipMask[i] = isTile ? 0 : 1;
  }

  const total = width * height;
  const minArea = Math.max(120, total * 0.0006);
  const maxArea = total * 0.3;
  const closeRadius = Math.max(2, Math.round(Math.min(width, height) * 0.007));
  const closedMask = closing(tileMask, width, height, closeRadius);
  const components = connectedComponents(closedMask, width, height, minArea);

  const tiles = [];
  let unresolved = 0;
  for (const pixels of components) {
    if (pixels.length > maxArea) { unresolved += 1; continue; }
    const geom = componentGeometry(pixels, width);
    const aspect = geom.L / Math.max(1, geom.W);
    const fill = pixels.length / Math.max(1, geom.L * geom.W);
    if (aspect < 1.35 || aspect > 3.0 || fill < 0.55) { unresolved += 1; continue; }
    if (expectedW > 0 && (geom.W < expectedW * 0.55 || geom.W > expectedW * 1.8)) {
      unresolved += 1;
      continue;
    }
    const { counts, regularity } = countPips(pipMask, width, height, geom);
    const aspectScore = clamp01(1 - Math.abs(aspect - 2) / 1.2);
    const fillScore = clamp01((fill - 0.55) / 0.4);
    let halves = null;
    let confidence;
    if (counts[0] <= maxPip && counts[1] <= maxPip) {
      halves = counts;
      confidence = clamp01(0.25 + 0.3 * aspectScore + 0.2 * fillScore + 0.25 * regularity)
        * (0.55 + 0.45 * quality.score);
    } else {
      // contagem impossível para o conjunto: não inventa número
      confidence = 0.3;
      unresolved += 1;
    }
    const half = geom.L / 2;
    tiles.push({
      cx: geom.cx,
      cy: geom.cy,
      nx: geom.cx / width,
      ny: geom.cy / height,
      angle: geom.angle,
      L: geom.L,
      W: geom.W,
      dir: geom.dir,
      endA: { x: geom.cx - geom.dir.x * half, y: geom.cy - geom.dir.y * half },
      endB: { x: geom.cx + geom.dir.x * half, y: geom.cy + geom.dir.y * half },
      halves,
      confidence: Math.round(confidence * 1000) / 1000,
    });
  }

  tiles.sort((a, b) => (a.cy - b.cy) || (a.cx - b.cx));
  return { width, height, tiles, unresolved, quality };
}
