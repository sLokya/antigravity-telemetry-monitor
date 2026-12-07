import { FALLBACK_MODEL_CATALOG, callLsRpc } from './contract.mjs';
import { cloneQuotaGroups } from '../quota/index.mjs';

let cachedModelMap = null;
let cachedModelMapTime = 0;

export async function getModelCatalogMap() {
  const now = Date.now();
  if (cachedModelMap && now - cachedModelMapTime < 3000) {
    return cachedModelMap;
  }
  const map = new Map();
  for (const [k, v] of Object.entries(FALLBACK_MODEL_CATALOG)) {
    map.set(k, { ...v, remainingFraction: null, resetTime: null, tagTitle: '' });
  }
  try {
    const data = await callLsRpc('GetCascadeModelConfigData', {});
    for (const item of data.clientModelConfigs || []) {
      const enumKey = item.modelOrAlias?.model || item.modelOrAlias?.alias || '';
      if (enumKey) {
        const fb = FALLBACK_MODEL_CATALOG[enumKey] || {};
        map.set(enumKey, {
          modelId: item.modelId || fb.modelId || enumKey,
          label: item.label || fb.label || enumKey,
          tier: fb.tier || '',
          remainingFraction: item.quotaInfo?.remainingFraction ?? null,
          resetTime: item.quotaInfo?.resetTime || null,
          tagTitle: item.tagTitle || '',
          tagDescription: item.tagDescription || '',
        });
      }
    }
    cachedModelMap = map;
    cachedModelMapTime = now;
  } catch {
    // fallback if RPC fails
  }
  return map;
}

let cachedQuotaGroups = null;
let cachedQuotaGroupsTime = 0;

export async function getUserQuotaGroups() {
  const now = Date.now();
  if (cachedQuotaGroups && now - cachedQuotaGroupsTime < 3000) {
    return cloneQuotaGroups(cachedQuotaGroups);
  }
  const result = {};
  try {
    const res = await callLsRpc('RetrieveUserQuotaSummary', {});
    const groups = res?.response?.groups || res?.groups || [];
    for (const g of groups) {
      const name = String(g.displayName || '').toLowerCase();
      const key = name.includes('gemini') ? 'gemini' : '3p';
      const buckets = g.buckets || [];
      const b5h = buckets.find((b) => b.window === '5h' || String(b.bucketId || '').endsWith('5h'));
      const bWeekly = buckets.find(
        (b) => b.window === 'weekly' || String(b.bucketId || '').endsWith('weekly')
      );
      result[key] = {
        displayName: g.displayName || key,
        fiveHour: b5h
          ? {
              remainingFraction: b5h.remainingFraction ?? 0,
              resetTime: b5h.resetTime || null,
              disabled: Boolean(b5h.disabled),
            }
          : null,
        weekly: bWeekly
          ? {
              remainingFraction: bWeekly.remainingFraction ?? 0,
              resetTime: bWeekly.resetTime || null,
              disabled: Boolean(bWeekly.disabled),
            }
          : null,
      };
    }
    cachedQuotaGroups = result;
    cachedQuotaGroupsTime = now;
  } catch {
    // fallback if RetrieveUserQuotaSummary fails
  }
  return cloneQuotaGroups(cachedQuotaGroups || result);
}
