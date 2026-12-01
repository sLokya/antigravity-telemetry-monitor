export {
  LOCAL_SPEND_LEDGER_FILE,
  RATE_SAMPLES_FILE,
  DEFAULT_LEDGER_RULES,
  DEFAULT_SAMPLE_RULES,
  QUOTA_RATES_OVERRIDE_FILE,
  FAMILY_QUOTA_STATE_FILE,
  CALIBRATION_STATE_FILE,
  DEFAULT_TOKEN_WEIGHTS,
  DEFAULT_POOL_TOKEN_WEIGHTS,
  DEFAULT_POOL_RATES,
  DEFAULT_FAMILY_DETECTION,
  DEFAULT_CALIBRATION_RULES,
  loadQuotaRatesConfig,
  resolveModelQuotaRate,
  resolveModelEquivalence,
  normalizePoolSnapshots,
  invalidateQuotaRatesCache,
  readRawQuotaRatesOverride,
  saveQuotaPoolRateOverride,
  resetQuotaRatesOverride,
} from './contract.mjs';

export {
  computeWeightedTokens,
  estimateQuotaFromByModel,
  estimateTurnQuotaUsage,
  estimateTotalsQuotaUsage,
} from './estimator.mjs';

export {
  cloneQuotaGroups,
  mergeCatalogQuotaFallback,
  buildCodexQuotaFromRateLimits,
  pickLatestCodexQuota,
} from './pool_snapshot.mjs';

export {
  computeLocalSpendDeltas,
  clearLocalSpendLedgerCacheForTest,
} from './local_spend_ledger.mjs';

export { updateRateSamples, clearRateSamplesCacheForTest } from './rate_samples.mjs';

export { fitPoolRegression, evaluateRateDrift } from './rate_regression.mjs';

export {
  updateQuotaTrackers,
  adoptRegressionBaseline,
  clearRegressionSamples,
} from './pipeline.mjs';

import {
  adoptRegressionBaseline,
  clearRegressionSamples,
} from './pipeline.mjs';

import {
  resetFamilyQuotaTracker,
  clearFamilyQuotaCacheForTest,
} from './family_detector.mjs';

import {
  startSoloCalibrationWindow,
  applyPoolCalibration,
  resetCalibratedPoolRates,
  clearCalibrationCacheForTest,
} from './calibrator.mjs';

export {
  resetFamilyQuotaTracker,
  clearFamilyQuotaCacheForTest,
  startSoloCalibrationWindow,
  applyPoolCalibration,
  resetCalibratedPoolRates,
  clearCalibrationCacheForTest,
};

export function handleQuotaAction(data, nowMs = Date.now()) {
  const action = data?.action;
  const poolKey = typeof data?.poolKey === 'string' ? data.poolKey : '';

  if (action === 'reset_family_quota') {
    resetFamilyQuotaTracker({ poolKey, nowMs });
    return { ok: true, message: '已重置预期家庭成员使用额度基线' };
  }
  if (action === 'start_calibration_window') {
    const res = startSoloCalibrationWindow({ poolKey, nowMs });
    return {
      ...res,
      message: poolKey
        ? `已重置 ${poolKey} 单人校准起点，请独享运行 1-2 轮重任务（5h 实降 ≥1% 或周实降 ≥0.5%）后点击校准`
        : '已重置全部配额池单人校准起点，请独享运行重任务（5h 实降 ≥1% 或周实降 ≥0.5%）后点击校准',
    };
  }
  if (action === 'calibrate_quota' || action === 'apply_overestimate_fix') {
    const res = applyPoolCalibration({
      poolKey,
      mode: action === 'apply_overestimate_fix' ? 'overestimate_fix' : 'solo',
      nowMs,
    });
    if (res.ok) {
      resetFamilyQuotaTracker({ poolKey, nowMs });
    }
    return res;
  }
  if (action === 'reset_quota_rates') {
    const res = resetCalibratedPoolRates({ poolKey, nowMs });
    if (res.ok) {
      resetFamilyQuotaTracker({ poolKey, nowMs });
    }
    return res;
  }
  if (action === 'adopt_regression_baseline') {
    const res = adoptRegressionBaseline({ poolKey, nowMs });
    if (res.ok) resetFamilyQuotaTracker({ poolKey, nowMs });
    return res;
  }
  if (action === 'clear_regression_samples') {
    return clearRegressionSamples({ poolKey, nowMs });
  }
  return null;
}
