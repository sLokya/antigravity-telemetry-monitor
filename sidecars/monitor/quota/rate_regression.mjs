import { DEFAULT_POOL_TOKEN_WEIGHTS, DEFAULT_SAMPLE_RULES } from './contract.mjs';

const SUBSETS = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]];

function round2(n) {
  return +Number(n).toFixed(2);
}

function round4(n) {
  return +Number(n).toFixed(4);
}

function detSmall(m) {
  const n = m.length;
  if (n === 1) return m[0][0];
  if (n === 2) return m[0][0] * m[1][1] - m[0][1] * m[1][0];
  return (
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  );
}

function solveLinearSystem(mat, rhs) {
  const n = rhs.length;
  if (Math.abs(detSmall(mat)) < 1e-30) return null;
  const a = mat.map((row, i) => [...row, rhs[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let bestVal = Math.abs(a[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(a[r][col]);
      if (v > bestVal) {
        bestVal = v;
        pivotRow = r;
      }
    }
    if (bestVal < 1e-30) return null;
    if (pivotRow !== col) {
      const tmp = a[col];
      a[col] = a[pivotRow];
      a[pivotRow] = tmp;
    }
    const piv = a[col][col];
    for (let j = col; j <= n; j++) a[col][j] /= piv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        a[r][j] -= factor * a[col][j];
      }
    }
  }
  return a.map((row) => row[n]);
}

function solveNnls3WithPrior(pts, beta0, priorStrength) {
  const n = pts.length;
  const meanY2 = pts.reduce((acc, p) => acc + p.y * p.y, 0) / n;
  const sqrtLam = Math.sqrt(Math.max(0, priorStrength * meanY2));

  const augRows = pts.map((p) => ({ x: p.x, y: p.y }));
  for (let j = 0; j < 3; j++) {
    if (beta0[j] > 0 && sqrtLam > 0) {
      const x = [0, 0, 0];
      x[j] = sqrtLam / beta0[j];
      augRows.push({ x, y: sqrtLam });
    }
  }

  let bestBeta = null;
  let bestSse = Infinity;

  for (const sub of SUBSETS) {
    const m = sub.length;
    const ata = Array.from({ length: m }, () => Array(m).fill(0));
    const aty = Array(m).fill(0);

    for (const row of augRows) {
      for (let i = 0; i < m; i++) {
        const xi = row.x[sub[i]];
        aty[i] += xi * row.y;
        for (let j = 0; j < m; j++) {
          ata[i][j] += xi * row.x[sub[j]];
        }
      }
    }

    const sol = solveLinearSystem(ata, aty);
    if (!sol || sol.some((v) => !Number.isFinite(v) || v < 0)) continue;

    const beta = [0, 0, 0];
    for (let i = 0; i < m; i++) beta[sub[i]] = sol[i];

    let sse = 0;
    for (const row of augRows) {
      const pred = row.x[0] * beta[0] + row.x[1] * beta[1] + row.x[2] * beta[2];
      const err = pred - row.y;
      sse += err * err;
    }

    if (sse < bestSse) {
      bestSse = sse;
      bestBeta = beta;
    }
  }

  return bestBeta;
}

function fitScaleOnly(pts, w0) {
  let num = 0;
  let den = 0;
  for (const p of pts) {
    const z = w0.input * p.x[0] + w0.cacheRead * p.x[1] + w0.output * p.x[2];
    num += z * p.y;
    den += z * z;
  }
  const k = den > 0 ? num / den : 0;
  const safeK = k > 0 ? k : 1e-9;
  const inNorm = w0.input > 0 ? w0.input : 1;
  return {
    k: safeK,
    weights: {
      input: 1,
      cacheRead: w0.cacheRead / inNorm,
      output: w0.output / inNorm,
    },
    rate: 1 / (safeK * inNorm),
  };
}

function prefilterByMedianRate(pts, w0, rules) {
  if (pts.length < 4 || !Number.isFinite(rules.prefilterRateFactor) || rules.prefilterRateFactor <= 1) {
    return { pts, removed: 0 };
  }
  const rates = pts.map(
    (p) => (w0.input * p.x[0] + w0.cacheRead * p.x[1] + w0.output * p.x[2]) / p.y
  );
  const medRate = median(rates);
  if (!(medRate > 0)) return { pts, removed: 0 };
  const kept = pts.filter((_, idx) => {
    const ratio = rates[idx] / medRate;
    return ratio <= rules.prefilterRateFactor && ratio >= 1 / rules.prefilterRateFactor;
  });
  if (kept.length >= rules.minSamplesScale) {
    return { pts: kept, removed: pts.length - kept.length };
  }
  return { pts, removed: 0 };
}

function normalizeAndClampWeights(beta, pts, rules) {
  if (!beta || !(beta[0] > 0)) return null;
  const weights = {
    input: 1,
    cacheRead: Math.min(rules.maxCacheWeight, Math.max(rules.minCacheWeight, beta[1] / beta[0])),
    output: Math.min(rules.maxOutputWeight, Math.max(rules.minOutputWeight, beta[2] / beta[0])),
  };
  const scaleRefit = fitScaleOnly(pts, weights);
  return { weights, rate: scaleRefit.rate };
}

export function fitPoolRegression(samples = [], poolKey = 'gemini') {
  const rules = DEFAULT_SAMPLE_RULES;
  const w0 = DEFAULT_POOL_TOKEN_WEIGHTS[poolKey] || DEFAULT_POOL_TOKEN_WEIGHTS.gemini;

  const valid = [];
  for (const s of samples || []) {
    if (!s || typeof s !== 'object') continue;
    const x = [Number(s.tIn) || 0, Number(s.tCache) || 0, Number(s.tOut) || 0];
    const y = Number(s.drop5hPct) || 0;
    if (y > 0 && x[0] + x[1] + x[2] > 0) {
      valid.push({
        x,
        y,
        endedAtMs: Number(s.endedAtMs) || 0,
        dropWeeklyPct: s.dropWeeklyPct != null && Number.isFinite(Number(s.dropWeeklyPct))
          ? Number(s.dropWeeklyPct)
          : null,
      });
    }
  }

  if (valid.length < rules.minSamplesScale) {
    return { status: 'insufficient', n: valid.length };
  }

  const pre = prefilterByMedianRate(valid, w0, rules);
  const prePts = pre.pts;
  let activePts = prePts;
  let status = 'scale_only';
  let note = '';
  let nnlsOutliers = 0;

  const scaleFit = fitScaleOnly(prePts, w0);
  let weights = scaleFit.weights;
  let rate = scaleFit.rate;

  if (prePts.length >= rules.minSamplesFull) {
    const beta0 = [scaleFit.k * w0.input, scaleFit.k * w0.cacheRead, scaleFit.k * w0.output];
    const beta = solveNnls3WithPrior(prePts, beta0, rules.priorStrength);
    const cand = normalizeAndClampWeights(beta, prePts, rules);

    if (cand) {
      const kept = prePts.filter((p) => {
        const pred =
          (cand.weights.input * p.x[0] +
            cand.weights.cacheRead * p.x[1] +
            cand.weights.output * p.x[2]) /
          cand.rate;
        const relErr = Math.abs(p.y - pred) / Math.max(pred, 1e-9);
        return relErr <= rules.outlierRelErr;
      });
      nnlsOutliers = prePts.length - kept.length;

      if (nnlsOutliers > 0 && kept.length >= rules.minSamplesFull) {
        activePts = kept;
        const keptScale = fitScaleOnly(kept, w0);
        const keptBeta0 = [
          keptScale.k * w0.input,
          keptScale.k * w0.cacheRead,
          keptScale.k * w0.output,
        ];
        const refit = solveNnls3WithPrior(kept, keptBeta0, rules.priorStrength);
        const refitCand = normalizeAndClampWeights(refit, kept, rules);
        if (refitCand) {
          status = 'full';
          weights = refitCand.weights;
          rate = refitCand.rate;
        } else {
          status = 'scale_only';
          note = 'degenerate';
          weights = keptScale.weights;
          rate = keptScale.rate;
        }
      } else {
        status = 'full';
        weights = cand.weights;
        rate = cand.rate;
      }
    } else {
      status = 'scale_only';
      note = 'degenerate';
    }
  }

  let sse = 0;
  let sumY = 0;
  for (const p of activePts) sumY += p.y;
  const meanY = sumY / activePts.length;
  let sst = 0;
  for (const p of activePts) {
    const yHat = (weights.input * p.x[0] + weights.cacheRead * p.x[1] + weights.output * p.x[2]) / rate;
    const err = p.y - yHat;
    sse += err * err;
    const dev = p.y - meanY;
    sst += dev * dev;
  }
  const r2 = sst > 0 ? round4(1 - sse / sst) : null;
  const rmsePct = round4(Math.sqrt(sse / activePts.length));

  let sumH5 = 0;
  let sumWk = 0;
  for (const p of activePts) {
    if (p.dropWeeklyPct != null) {
      sumH5 += p.y;
      sumWk += p.dropWeeklyPct;
    }
  }
  const weeklyTo5hRatio = sumH5 >= 1 ? round4(sumWk / sumH5) : null;

  const sampleRates = valid.slice(-6).map((p) => {
    const wTok = weights.input * p.x[0] + weights.cacheRead * p.x[1] + weights.output * p.x[2];
    return {
      endedAtMs: p.endedAtMs,
      rate: Math.round(wTok / p.y),
      drop: round2(p.y),
    };
  });

  return {
    status,
    ...(note ? { note } : {}),
    n: valid.length,
    outliers: pre.removed + nnlsOutliers,
    weights: {
      input: round4(weights.input),
      cacheRead: round4(weights.cacheRead),
      output: round4(weights.output),
    },
    wTokPer1Pct5h: Math.round(rate),
    weeklyTo5hRatio,
    r2,
    rmsePct,
    sampleRates,
  };
}

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function evaluateRateDrift(samples = [], baseline = null) {
  if (!baseline || !baseline.wTokPer1Pct5h) return null;
  const rules = DEFAULT_SAMPLE_RULES;
  const fixedAtMs = Number(baseline.fixedAtMs) || 0;
  const w = baseline.weights || DEFAULT_POOL_TOKEN_WEIGHTS.gemini;

  const recent = (samples || [])
    .filter((s) => {
      if (!s) return false;
      const ended = Number(s.endedAtMs) || 0;
      const drop = Number(s.drop5hPct) || 0;
      const tok = (Number(s.tIn) || 0) + (Number(s.tCache) || 0) + (Number(s.tOut) || 0);
      return ended > fixedAtMs && drop > 0 && tok > 0;
    })
    .slice(-rules.recentN);

  if (recent.length < rules.minRecentForDrift) {
    return { status: 'collecting', count: recent.length };
  }

  const rates = recent.map((s) => {
    const wTok =
      (w.input || 1) * (Number(s.tIn) || 0) +
      (w.cacheRead || 0.1) * (Number(s.tCache) || 0) +
      (w.output || 6) * (Number(s.tOut) || 0);
    return wTok / Number(s.drop5hPct);
  });

  const recentMedianRate = median(rates);
  const baseRate = Number(baseline.wTokPer1Pct5h);
  const ratio = recentMedianRate / baseRate;
  const downCount = rates.filter((r) => r / baseRate <= rules.driftConsistDown).length;
  const upCount = rates.filter((r) => r / baseRate >= rules.driftConsistUp).length;

  let status = 'stable';
  if (ratio <= rules.driftDownRatio && downCount >= recent.length - 1) {
    status = 'cut_suspected';
  } else if (ratio >= rules.driftUpRatio && upCount >= recent.length - 1) {
    status = 'raise_suspected';
  }

  return {
    status,
    ratio: round4(ratio),
    recentMedianRate: Math.round(recentMedianRate),
    count: recent.length,
    firstRecentEndedAtMs: Number(recent[0].endedAtMs) || 0,
  };
}
