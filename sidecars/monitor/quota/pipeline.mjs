import {
  DEFAULT_POOL_RATES,
  DEFAULT_SAMPLE_RULES,
  loadQuotaRatesConfig,
  normalizePoolSnapshots,
  saveQuotaPoolRateOverride,
} from './contract.mjs';
import { computeLocalSpendDeltas } from './local_spend_ledger.mjs';
import { updateFamilyQuotaTracker } from './family_detector.mjs';
import { updateQuotaCalibrationTracker } from './calibrator.mjs';
import {
  clearRateSamples,
  readRateSamples,
  setRateBaseline,
  trimSamplesBefore,
  updateRateSamples,
} from './rate_samples.mjs';
import { evaluateRateDrift, fitPoolRegression } from './rate_regression.mjs';

const POOLS = ['gemini', '3p', 'codex'];

function applyBaseline(pk, fit, source, nowMs, ratesCfg = loadQuotaRatesConfig(nowMs)) {
  const weeklyTo5hRatio =
    fit.weeklyTo5hRatio ??
    ratesCfg?.pools?.[pk]?.weeklyTo5hRatio ??
    DEFAULT_POOL_RATES[pk].weeklyTo5hRatio;
  const baseline = {
    wTokPer1Pct5h: fit.wTokPer1Pct5h,
    weights: fit.weights,
    weeklyTo5hRatio,
    n: fit.n,
    r2: fit.r2,
    fixedAtMs: nowMs,
    source,
  };
  setRateBaseline({ poolKey: pk, baseline, nowMs });
  saveQuotaPoolRateOverride(pk, {
    wTokPer1Pct5h: fit.wTokPer1Pct5h,
    weeklyTo5hRatio,
    weights: fit.weights,
    calibratedAtMs: nowMs,
    note: `regression_${source}(n=${fit.n},r2=${fit.r2})`,
  });
  return baseline;
}

function buildRegressionReport(sampleState, nowMs, ratesCfg) {
  const pools = {};
  const driftAlerts = [];

  for (const pk of POOLS) {
    const p = sampleState?.pools?.[pk] || {
      samples: [],
      baseline: null,
      segment: null,
      idleDropPct24h: 0,
    };
    const fit = fitPoolRegression(p.samples, pk);
    let baseline = p.baseline || null;
    let drift = evaluateRateDrift(p.samples, baseline);

    if (
      !baseline &&
      (fit.status === 'full' ||
        (fit.status === 'scale_only' && fit.n >= DEFAULT_SAMPLE_RULES.minSamplesFull)) &&
      fit.r2 != null &&
      fit.r2 >= DEFAULT_SAMPLE_RULES.autoBaselineMinR2
    ) {
      baseline = applyBaseline(pk, fit, 'auto', nowMs, ratesCfg);
      drift = evaluateRateDrift(p.samples, baseline);
    }

    pools[pk] = {
      fit,
      drift,
      baseline,
      samplesCount: p.samples.length,
      segment: p.segment,
      idleDropPct24h: p.idleDropPct24h,
    };

    if (drift && drift.status !== 'stable' && drift.status !== 'collecting') {
      driftAlerts.push({
        poolKey: pk,
        ...drift,
        baselineRate: baseline.wTokPer1Pct5h,
      });
    }
  }

  return { pools, driftAlerts };
}

export function updateQuotaTrackers({
  quotaGroups = null,
  codexQuota = null,
  localConvEstimates = {},
  recentLocalSpendByPool = null,
  activeModelByPool = {},
  nowMs = Date.now(),
} = {}) {
  const ratesCfg = loadQuotaRatesConfig(nowMs);
  const { deltas, skipPools } = computeLocalSpendDeltas({
    localConvEstimates,
    nowMs,
    ratesCfg,
  });
  const familyQuotaUsage = updateFamilyQuotaTracker({
    quotaGroups,
    codexQuota,
    localDeltas: deltas,
    skipPools,
    recentLocalSpendByPool,
    nowMs,
  });
  const quotaCalibration = updateQuotaCalibrationTracker({
    quotaGroups,
    codexQuota,
    localDeltas: deltas,
    skipPools,
    activeModelByPool,
    nowMs,
  });
  const snapshots = normalizePoolSnapshots(quotaGroups, codexQuota);
  const sampleState = updateRateSamples({ snapshots, localDeltas: deltas, skipPools, nowMs });
  const regression = buildRegressionReport(sampleState, nowMs, ratesCfg);
  if (quotaCalibration) quotaCalibration.regression = regression;
  return { familyQuotaUsage, quotaCalibration };
}

export function adoptRegressionBaseline({ poolKey, nowMs = Date.now() } = {}) {
  if (!poolKey || !POOLS.includes(poolKey)) {
    return { ok: false, error: `无效的配额池: ${poolKey || '--'}` };
  }
  let sampleState = readRateSamples({ nowMs });
  let p = sampleState.pools?.[poolKey];
  const drift = evaluateRateDrift(p?.samples || [], p?.baseline || null);
  if (
    drift &&
    (drift.status === 'cut_suspected' || drift.status === 'raise_suspected') &&
    drift.firstRecentEndedAtMs > 0
  ) {
    trimSamplesBefore({ poolKey, beforeMs: drift.firstRecentEndedAtMs, nowMs });
    sampleState = readRateSamples({ nowMs });
    p = sampleState.pools?.[poolKey];
  }
  const fit = fitPoolRegression(p?.samples || [], poolKey);
  if (fit.status === 'insufficient') {
    return { ok: false, error: '样本不足（需≥2个结算窗口）' };
  }
  applyBaseline(poolKey, fit, 'manual', nowMs);
  return {
    ok: true,
    message: `已采用 ${poolKey} 回归基准：${fit.wTokPer1Pct5h} wTok/1%（cache ${fit.weights.cacheRead}，out ${fit.weights.output}，n=${fit.n}）`,
  };
}

export function clearRegressionSamples({ poolKey = '', nowMs = Date.now() } = {}) {
  clearRateSamples({ poolKey, nowMs });
  return {
    ok: true,
    message: poolKey ? `已清空 ${poolKey} 回归样本` : '已清空全部回归样本',
  };
}
