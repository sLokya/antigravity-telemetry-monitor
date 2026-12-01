import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { FAMILY_QUOTA_STATE_FILE, loadQuotaRatesConfig, normalizePoolSnapshots } from './contract.mjs';

const POOLS = ['gemini', '3p', 'codex'];
const WINDOWS = ['fiveHour', 'weekly'];
const FLUSH_INTERVAL_MS = 4000;

let state = null;
let dirty = false;
let lastFlushMs = 0;
let lastFileMtimeMs = -1;

function round2(n) {
  return +Number(n).toFixed(2);
}

function round4(n) {
  return +Number(n).toFixed(4);
}

function parseIsoMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function loadState(stateFile = FAMILY_QUOTA_STATE_FILE) {
  let diskMtime = -1;
  try {
    if (existsSync(stateFile)) diskMtime = statSync(stateFile).mtimeMs;
  } catch {
    diskMtime = -1;
  }
  if (state && state._file === stateFile && diskMtime === lastFileMtimeMs) return state;
  lastFileMtimeMs = diskMtime;
  try {
    if (diskMtime >= 0) {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.pools && typeof parsed.pools === 'object') {
        if (parsed.version !== 2 || 'knownConvEst' in parsed || 'reseedPools' in parsed || 'poolRateSigs' in parsed) {
          dirty = true;
        }
        state = {
          _file: stateFile,
          version: 2,
          updatedAtMs: Number(parsed.updatedAtMs) || Date.now(),
          pools: parsed.pools,
        };
        return state;
      }
    }
  } catch {
    // start fresh on corrupt state file
  }
  state = {
    _file: stateFile,
    version: 2,
    updatedAtMs: 0,
    pools: {},
  };
  return state;
}

function saveState(st, nowMs, force = false) {
  if (!st || !st._file) return;
  if (!force && (!dirty || nowMs - lastFlushMs < FLUSH_INTERVAL_MS)) return;
  try {
    const dir = dirname(st._file);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const { _file: _drop, ...serializable } = st;
    serializable.updatedAtMs = nowMs;
    writeFileSync(st._file, JSON.stringify(serializable, null, 2), 'utf-8');
    lastFileMtimeMs = statSync(st._file).mtimeMs;
    dirty = false;
    lastFlushMs = nowMs;
  } catch {
    // ignore disk write errors
  }
}

function pruneRecentEvents(events, cutoffMs) {
  if (!Array.isArray(events) || events.length === 0) return [];
  return events.filter((e) => e && Number(e.tsMs) >= cutoffMs);
}

function sumRecentEvents(events, field) {
  let sum = 0;
  for (const e of events || []) {
    sum += Number(e?.[field]) || 0;
  }
  return sum;
}

function updateWindowState(winState, currPct, currReset, localDelta, graceSeedPct, cfg, nowMs) {
  if (currPct === null) {
    return winState || null;
  }

  if (!winState || typeof winState.baselineRemainingPct !== 'number') {
    dirty = true;
    return {
      baselineRemainingPct: currPct,
      lastRemainingPct: currPct,
      resetTime: currReset || null,
      localEstPct: 0,
      graceRemainingPct: round4(Math.max(0, graceSeedPct || 0)),
      startedAtMs: nowMs,
      lastDivergeAtMs: 0,
      lastExcessPct: 0,
    };
  }

  const prevResetMs = parseIsoMs(winState.resetTime);
  const currResetMs = parseIsoMs(currReset);
  const resetJumped =
    prevResetMs > 0 && currResetMs > 0 && currResetMs - prevResetMs > cfg.resetShiftMs;
  const refilled = currPct > winState.lastRemainingPct + cfg.refillResetPct;

  if (resetJumped || refilled) {
    dirty = true;
    return {
      baselineRemainingPct: currPct,
      lastRemainingPct: currPct,
      resetTime: currReset || null,
      localEstPct: 0,
      graceRemainingPct: round4(Math.max(0, graceSeedPct || 0)),
      startedAtMs: nowMs,
      lastDivergeAtMs: 0,
      lastExcessPct: 0,
    };
  }

  if (localDelta > 0) {
    winState.localEstPct = round4((winState.localEstPct || 0) + localDelta);
    dirty = true;
  }

  // Absorb delayed LS/provider settlement drops from recent local turns that finished
  // shortly before a baseline reset/restart, preventing false family-usage alerts.
  const withinGrace = nowMs - (winState.startedAtMs || 0) <= cfg.delayedSettlementWindowMs;
  if (
    withinGrace &&
    currPct < winState.lastRemainingPct &&
    (winState.graceRemainingPct || 0) > 0
  ) {
    const stepDrop = winState.lastRemainingPct - currPct;
    const absorb = Math.min(stepDrop, winState.graceRemainingPct);
    if (absorb > 0) {
      winState.baselineRemainingPct = round4(Math.max(currPct, winState.baselineRemainingPct - absorb));
      winState.graceRemainingPct = round4(Math.max(0, winState.graceRemainingPct - absorb));
      dirty = true;
    }
  } else if (!withinGrace && (winState.graceRemainingPct || 0) > 0) {
    winState.graceRemainingPct = 0;
    dirty = true;
  }

  if (currPct !== winState.lastRemainingPct) {
    winState.lastRemainingPct = currPct;
    dirty = true;
  }
  if (currReset && currReset !== winState.resetTime) {
    winState.resetTime = currReset;
    dirty = true;
  }

  return winState;
}

export function updateFamilyQuotaTracker({
  quotaGroups = null,
  codexQuota = null,
  localDeltas = {},
  skipPools = new Set(),
  recentLocalSpendByPool = null,
  nowMs = Date.now(),
  stateFile = FAMILY_QUOTA_STATE_FILE,
} = {}) {
  const skip = skipPools instanceof Set ? skipPools : new Set(Array.isArray(skipPools) ? skipPools : []);
  const ratesCfg = loadQuotaRatesConfig(nowMs);
  const cfg = ratesCfg.familyDetection;
  const st = loadState(stateFile);
  const snapshots = normalizePoolSnapshots(quotaGroups, codexQuota);

  const byPool = {};
  let latestDivergeAtMs = 0;
  const cutoffMs = nowMs - cfg.delayedSettlementWindowMs;

  for (const pk of POOLS) {
    const snap = snapshots[pk];
    if (!st.pools[pk]) st.pools[pk] = { fiveHour: null, weekly: null, recentLocalEvents: [] };
    st.pools[pk].recentLocalEvents = pruneRecentEvents(st.pools[pk].recentLocalEvents, cutoffMs);

    const delta = localDeltas?.[pk] || { fiveHour: 0, weekly: 0 };
    const skipDelta = skip.has(pk);
    if (!skipDelta && (delta.fiveHour > 0 || delta.weekly > 0)) {
      st.pools[pk].recentLocalEvents.push({
        tsMs: nowMs,
        h5: round4(delta.fiveHour),
        wk: round4(delta.weekly),
      });
      dirty = true;
    }

    const recentFromEvents5h = sumRecentEvents(st.pools[pk].recentLocalEvents, 'h5');
    const recentFromEventsWk = sumRecentEvents(st.pools[pk].recentLocalEvents, 'wk');
    const recentFromStore = recentLocalSpendByPool?.[pk] || null;
    const graceSeed5h =
      Math.max(recentFromEvents5h, Number(recentFromStore?.h5) || 0) * cfg.delayedSettlementFactor;
    const graceSeedWk =
      Math.max(recentFromEventsWk, Number(recentFromStore?.wk) || 0) * cfg.delayedSettlementFactor;

    for (const win of WINDOWS) {
      const nb = snap?.[win] || null;
      const currPct = nb ? nb.pct : null;
      const currReset = nb?.resetTime || null;
      const deltaLocal = skipDelta ? 0 : delta[win] || 0;
      const graceSeed = win === 'fiveHour' ? graceSeed5h : graceSeedWk;
      if (skip.has(pk) && st.pools[pk][win]) {
        st.pools[pk][win].graceRemainingPct = round4(
          Math.max(st.pools[pk][win].graceRemainingPct || 0, graceSeed)
        );
      }
      st.pools[pk][win] = updateWindowState(
        st.pools[pk][win],
        currPct,
        currReset,
        deltaLocal,
        graceSeed,
        cfg,
        nowMs
      );
    }

    const h5 = st.pools[pk].fiveHour;
    const wk = st.pools[pk].weekly;

    const h5Actual = h5 ? Math.max(0, h5.baselineRemainingPct - h5.lastRemainingPct) : 0;
    const h5Local = h5 ? Math.max(0, h5.localEstPct || 0) : 0;
    const h5Excess = Math.max(0, h5Actual - h5Local);

    const wkActual = wk ? Math.max(0, wk.baselineRemainingPct - wk.lastRemainingPct) : 0;
    const wkLocal = wk ? Math.max(0, wk.localEstPct || 0) : 0;
    const wkExcess = Math.max(0, wkActual - wkLocal);

    const h5RawTriggered =
      h5 !== null &&
      h5Excess >= cfg.minFiveHourExcessPct &&
      h5Excess >= h5Local * cfg.minRelativeRatio;
    // During active local usage, 5h buckets (especially Gemini) experience global load smoothing;
    // cross-check with weekly excess when a weekly snapshot exists unless 5h gap is unmistakably large.
    const h5Triggered =
      h5RawTriggered &&
      (h5Local < 0.1 ||
        wk === null ||
        wkExcess >= cfg.activeGapMinWeeklyExcessPct ||
        h5Excess >= cfg.activeGapOverride5hExcessPct);
    const wkTriggered =
      wk !== null &&
      wkExcess >= cfg.minWeeklyExcessPct &&
      wkExcess >= wkLocal * cfg.minRelativeRatio;

    if (h5Triggered || wkTriggered) {
      if (h5 && h5Excess > (h5.lastExcessPct || 0) + 0.05) {
        h5.lastDivergeAtMs = nowMs;
        h5.lastExcessPct = round4(h5Excess);
        dirty = true;
      }
      if (wk && wkExcess > (wk.lastExcessPct || 0) + 0.05) {
        wk.lastDivergeAtMs = nowMs;
        wk.lastExcessPct = round4(wkExcess);
        dirty = true;
      }

      const poolDivergeAt = Math.max(h5?.lastDivergeAtMs || 0, wk?.lastDivergeAtMs || 0) || nowMs;
      if (poolDivergeAt > latestDivergeAtMs) latestDivergeAtMs = poolDivergeAt;

      byPool[pk] = {
        fiveHourUsedPct: h5Excess >= 0.01 ? round2(h5Excess) : null,
        weeklyUsedPct: wkExcess >= 0.01 ? round2(wkExcess) : null,
        actualDrop5hPct: round2(h5Actual),
        localEst5hPct: round2(h5Local),
        actualDropWeeklyPct: round2(wkActual),
        localEstWeeklyPct: round2(wkLocal),
        confidence: h5Local < 0.1 && wkLocal < 0.05 ? 'idle_pure' : 'active_gap',
        isEstimated: true,
      };
    }
  }

  saveState(st, nowMs, skip.size === POOLS.length);

  if (Object.keys(byPool).length === 0) {
    return null;
  }

  return {
    active: true,
    updatedAtMs: latestDivergeAtMs || nowMs,
    byPool,
    isEstimated: true,
    source: 'family_quota_gap',
  };
}

export function resetFamilyQuotaTracker({
  poolKey = '',
  nowMs = Date.now(),
  stateFile = FAMILY_QUOTA_STATE_FILE,
} = {}) {
  const cfg = loadQuotaRatesConfig(nowMs).familyDetection;
  const st = loadState(stateFile);
  const targetPools = poolKey && POOLS.includes(poolKey) ? [poolKey] : POOLS;
  const cutoffMs = nowMs - cfg.delayedSettlementWindowMs;
  for (const pk of targetPools) {
    const p = st.pools?.[pk];
    if (!p) continue;
    p.recentLocalEvents = pruneRecentEvents(p.recentLocalEvents, cutoffMs);
    for (const win of WINDOWS) {
      const w = p[win];
      if (!w || typeof w.lastRemainingPct !== 'number') continue;
      const recentEst = sumRecentEvents(p.recentLocalEvents, win === 'fiveHour' ? 'h5' : 'wk');
      w.baselineRemainingPct = w.lastRemainingPct;
      w.localEstPct = 0;
      w.graceRemainingPct = round4(recentEst * cfg.delayedSettlementFactor);
      w.startedAtMs = nowMs;
      w.lastDivergeAtMs = 0;
      w.lastExcessPct = 0;
    }
  }
  dirty = true;
  saveState(st, nowMs, true);
  return true;
}

export function clearFamilyQuotaCacheForTest() {
  state = null;
  dirty = false;
  lastFlushMs = 0;
  lastFileMtimeMs = -1;
}
