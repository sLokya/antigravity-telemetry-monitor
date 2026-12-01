import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_LEDGER_RULES,
  LOCAL_SPEND_LEDGER_FILE,
  getPoolRateSignature,
  loadQuotaRatesConfig,
} from './contract.mjs';

const POOLS = ['gemini', '3p', 'codex'];

let state = null;
let dirty = false;
let lastFlushMs = 0;
let lastFileMtimeMs = -1;

function round4(n) {
  return +Number(n).toFixed(4);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function loadState(stateFile = LOCAL_SPEND_LEDGER_FILE) {
  let diskMtime = -1;
  try {
    if (existsSync(stateFile)) diskMtime = statSync(stateFile).mtimeMs;
  } catch {
    diskMtime = -1;
  }
  if (state && state._file === stateFile && diskMtime === lastFileMtimeMs) return state;
  lastFileMtimeMs = diskMtime;
  if (diskMtime >= 0) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (isPlainObject(parsed)) {
        state = {
          _file: stateFile,
          version: 2,
          lastUpdateMs: Number(parsed.lastUpdateMs) || 0,
          poolRateSigs: isPlainObject(parsed.poolRateSigs) ? parsed.poolRateSigs : {},
          knownConvEst: isPlainObject(parsed.knownConvEst) ? parsed.knownConvEst : null,
        };
        return state;
      }
    } catch {
      // start fresh on corrupt state file
    }
  }
  state = {
    _file: stateFile,
    version: 2,
    lastUpdateMs: 0,
    poolRateSigs: {},
    knownConvEst: null,
  };
  return state;
}

function saveState(st, nowMs, force = false) {
  if (!st || !st._file) return;
  if (!force && (!dirty || nowMs - lastFlushMs < DEFAULT_LEDGER_RULES.flushIntervalMs)) return;
  try {
    const dir = dirname(st._file);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const { _file: _drop, ...serializable } = st;
    writeFileSync(st._file, JSON.stringify(serializable, null, 2), 'utf-8');
    lastFileMtimeMs = statSync(st._file).mtimeMs;
    dirty = false;
    lastFlushMs = nowMs;
  } catch {
    // ignore disk write errors
  }
}

function normalizeConvInputs(localConvEstimates) {
  const out = {};
  if (!isPlainObject(localConvEstimates)) return out;
  for (const [cid, rawVal] of Object.entries(localConvEstimates)) {
    if (!isPlainObject(rawVal)) continue;
    const rawPools = isPlainObject(rawVal.pools) ? rawVal.pools : rawVal;
    const firstActivityMs = Number(rawVal.firstActivityMs) || 0;
    const pools = {};
    for (const pk of POOLS) {
      const v = rawPools[pk];
      if (!isPlainObject(v)) continue;
      const h5 = Number(v.h5) || 0;
      const wk = Number(v.wk) || 0;
      const wTok = Number(v.wTok) || 0;
      const tIn = Math.round(Number(v.tIn) || 0);
      const tCache = Math.round(Number(v.tCache) || 0);
      const tOut = Math.round(Number(v.tOut) || 0);
      if (h5 > 0 || wk > 0 || wTok > 0 || tIn > 0 || tCache > 0 || tOut > 0) {
        pools[pk] = { h5: round4(h5), wk: round4(wk), wTok: Math.round(wTok), tIn, tCache, tOut };
      }
    }
    if (Object.keys(pools).length > 0) {
      out[cid] = { pools, firstActivityMs };
    }
  }
  return out;
}

export function computeLocalSpendDeltas({
  localConvEstimates = {},
  nowMs = Date.now(),
  ratesCfg = loadQuotaRatesConfig(nowMs),
  stateFile = LOCAL_SPEND_LEDGER_FILE,
} = {}) {
  const st = loadState(stateFile);
  const deltas = {};
  for (const pk of POOLS) {
    deltas[pk] = { fiveHour: 0, weekly: 0, wTok: 0, tIn: 0, tCache: 0, tOut: 0 };
  }

  const skipPools = new Set();
  for (const pk of POOLS) {
    const sig = getPoolRateSignature(pk, ratesCfg);
    if (st.poolRateSigs[pk] !== sig) {
      st.poolRateSigs[pk] = sig;
      skipPools.add(pk);
      dirty = true;
    }
  }

  const normalized = normalizeConvInputs(localConvEstimates);
  const nextKnownPoolsOnly = {};
  for (const [cid, info] of Object.entries(normalized)) {
    nextKnownPoolsOnly[cid] = info.pools;
  }

  if (st.knownConvEst === null) {
    st.knownConvEst = nextKnownPoolsOnly;
    st.lastUpdateMs = nowMs;
    dirty = true;
    saveState(st, nowMs, true);
    return { deltas, skipPools: new Set(POOLS) };
  }

  const prevUpdate = st.lastUpdateMs || 0;
  const prevKnown = st.knownConvEst;
  const mergedKnown = { ...prevKnown };

  for (const [cid, info] of Object.entries(normalized)) {
    const isNewConv = !Object.prototype.hasOwnProperty.call(prevKnown, cid);
    const allowNewConvDelta =
      prevUpdate > 0 && info.firstActivityMs >= prevUpdate - DEFAULT_LEDGER_RULES.newConvGraceMs;
    const prevPools = prevKnown[cid] || {};
    const nextEntry = { ...prevPools };

    for (const pk of POOLS) {
      const c = info.pools[pk];
      if (!c) continue;

      if (skipPools.has(pk) || (isNewConv && !allowNewConvDelta)) {
        nextEntry[pk] = c;
        continue;
      }

      const hasPrevPool = Boolean(prevPools[pk]);
      const p = prevPools[pk] || { h5: 0, wk: 0, wTok: 0, tIn: 0, tCache: 0, tOut: 0 };
      const isLegacySplit = hasPrevPool && p.tIn === undefined;
      if (c.h5 > p.h5) deltas[pk].fiveHour += c.h5 - p.h5;
      if (c.wk > p.wk) deltas[pk].weekly += c.wk - p.wk;
      if (c.wTok > p.wTok) deltas[pk].wTok += c.wTok - p.wTok;
      if (!isLegacySplit) {
        if (c.tIn > (p.tIn || 0)) deltas[pk].tIn += c.tIn - (p.tIn || 0);
        if (c.tCache > (p.tCache || 0)) deltas[pk].tCache += c.tCache - (p.tCache || 0);
        if (c.tOut > (p.tOut || 0)) deltas[pk].tOut += c.tOut - (p.tOut || 0);
      }
      nextEntry[pk] = {
        h5: Math.max(p.h5, c.h5),
        wk: Math.max(p.wk, c.wk),
        wTok: Math.max(p.wTok, c.wTok),
        tIn: isLegacySplit ? c.tIn : Math.max(p.tIn || 0, c.tIn),
        tCache: isLegacySplit ? c.tCache : Math.max(p.tCache || 0, c.tCache),
        tOut: isLegacySplit ? c.tOut : Math.max(p.tOut || 0, c.tOut),
      };
    }

    mergedKnown[cid] = nextEntry;
  }

  const allKeys = Object.keys(mergedKnown);
  if (allKeys.length > DEFAULT_LEDGER_RULES.maxKnownConvs) {
    let count = allKeys.length;
    for (const k of allKeys) {
      if (count <= DEFAULT_LEDGER_RULES.maxKnownConvs) break;
      if (!Object.prototype.hasOwnProperty.call(nextKnownPoolsOnly, k)) {
        delete mergedKnown[k];
        count--;
      }
    }
  }

  st.knownConvEst = mergedKnown;
  st.lastUpdateMs = nowMs;
  dirty = true;
  saveState(st, nowMs, false);

  return { deltas, skipPools };
}

export function clearLocalSpendLedgerCacheForTest() {
  state = null;
  dirty = false;
  lastFlushMs = 0;
  lastFileMtimeMs = -1;
}
