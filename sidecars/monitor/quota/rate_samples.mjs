import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_LEDGER_RULES, DEFAULT_SAMPLE_RULES, RATE_SAMPLES_FILE } from './contract.mjs';

const POOLS = ['gemini', '3p', 'codex'];
const DAY_MS = 24 * 60 * 60 * 1000;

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

function emptyPoolRecord() {
  return { segment: null, samples: [], idleDrops: [], baseline: null };
}

function ensurePools(st) {
  if (!st.pools || typeof st.pools !== 'object') st.pools = {};
  for (const pk of POOLS) {
    const p = st.pools[pk];
    if (!p || typeof p !== 'object') {
      st.pools[pk] = emptyPoolRecord();
    } else {
      if (!Array.isArray(p.samples)) p.samples = [];
      if (!Array.isArray(p.idleDrops)) p.idleDrops = [];
      if (!('segment' in p)) p.segment = null;
      if (!('baseline' in p)) p.baseline = null;
    }
  }
}

function loadState(stateFile = RATE_SAMPLES_FILE) {
  let diskMtime = -1;
  try {
    if (existsSync(stateFile)) diskMtime = statSync(stateFile).mtimeMs;
  } catch {
    diskMtime = -1;
  }
  if (state && state._file === stateFile && diskMtime === lastFileMtimeMs) {
    return { st: state, isFirstInit: false };
  }
  lastFileMtimeMs = diskMtime;
  if (diskMtime >= 0) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.pools && typeof parsed.pools === 'object') {
        state = {
          _file: stateFile,
          version: 1,
          pools: parsed.pools,
        };
        ensurePools(state);
        return { st: state, isFirstInit: false };
      }
    } catch {
      // start fresh on corrupt state file
    }
  }
  state = { _file: stateFile, version: 1, pools: {} };
  ensurePools(state);
  dirty = true;
  return { st: state, isFirstInit: true };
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

function makeSegment(cur, wk, nowMs) {
  return {
    startPct: cur.pct,
    startResetTime: cur.resetTime || null,
    startWeeklyPct: wk?.pct ?? null,
    startWeeklyResetTime: wk?.resetTime || null,
    startedAtMs: nowMs,
    tIn: 0,
    tCache: 0,
    tOut: 0,
    lastActivityMs: 0,
    lastPct: cur.pct,
    lastPctChangeMs: nowMs,
    contaminated: false,
    idleDropPct: 0,
  };
}

function buildPublicSummary(st, nowMs) {
  const cutoff24h = nowMs - DAY_MS;
  const pools = {};
  for (const pk of POOLS) {
    const p = st.pools[pk] || emptyPoolRecord();
    const seg = p.segment;
    const idleDropPct24h = round2(
      (p.idleDrops || [])
        .filter((d) => d && Number(d.tsMs) >= cutoff24h)
        .reduce((acc, d) => acc + (Number(d.pct) || 0), 0)
    );
    pools[pk] = {
      samples: [...(p.samples || [])],
      baseline: p.baseline || null,
      segment: seg
        ? {
            tokens: Math.round((seg.tIn || 0) + (seg.tCache || 0) + (seg.tOut || 0)),
            dropPct: round2(Math.max(0, (seg.startPct || 0) - (seg.lastPct || 0))),
            contaminated: Boolean(seg.contaminated),
            startedAtMs: seg.startedAtMs || 0,
          }
        : null,
      idleDropPct24h,
    };
  }
  return { pools };
}

export function updateRateSamples({
  snapshots = {},
  localDeltas = {},
  skipPools = new Set(),
  nowMs = Date.now(),
  stateFile = RATE_SAMPLES_FILE,
} = {}) {
  const skip = skipPools instanceof Set ? skipPools : new Set(Array.isArray(skipPools) ? skipPools : []);
  const rules = DEFAULT_SAMPLE_RULES;
  const { st, isFirstInit } = loadState(stateFile);

  for (const pk of POOLS) {
    const cur = snapshots?.[pk]?.fiveHour || null;
    const wk = snapshots?.[pk]?.weekly || null;
    if (!cur) continue;

    const pState = st.pools[pk];
    const prevResetMs = parseIsoMs(pState.segment?.startResetTime);
    const curResetMs = parseIsoMs(cur.resetTime);
    const resetJumped =
      prevResetMs > 0 && curResetMs > 0 && curResetMs - prevResetMs > rules.resetShiftMs;
    const refilled = Boolean(pState.segment) && cur.pct > pState.segment.lastPct + rules.refillPct;

    if (!pState.segment || resetJumped || refilled) {
      pState.segment = makeSegment(cur, wk, nowMs);
      dirty = true;
    }

    const seg = pState.segment;
    const d = localDeltas?.[pk];
    const dIn = Number(d?.tIn) || 0;
    const dCache = Number(d?.tCache) || 0;
    const dOut = Number(d?.tOut) || 0;
    if (!skip.has(pk) && dIn + dCache + dOut > 0) {
      seg.tIn += dIn;
      seg.tCache += dCache;
      seg.tOut += dOut;
      seg.lastActivityMs = nowMs;
      dirty = true;
    }

    if (cur.pct < seg.lastPct) {
      const step = seg.lastPct - cur.pct;
      const tokSum = seg.tIn + seg.tCache + seg.tOut;
      if (tokSum === 0 && nowMs - seg.startedAtMs < rules.idleDropMs) {
        seg.startPct = cur.pct;
      } else if (seg.lastActivityMs === 0 || nowMs - seg.lastActivityMs > rules.idleDropMs) {
        seg.contaminated = true;
        seg.idleDropPct = round4((seg.idleDropPct || 0) + step);
        pState.idleDrops.push({ tsMs: nowMs, pct: round4(step) });
        if (pState.idleDrops.length > rules.maxIdleDrops) {
          pState.idleDrops = pState.idleDrops.slice(-rules.maxIdleDrops);
        }
      }
      seg.lastPctChangeMs = nowMs;
      seg.lastPct = cur.pct;
      dirty = true;
    }

    const drop = round4(seg.startPct - cur.pct);
    const tokSum = seg.tIn + seg.tCache + seg.tOut;
    const minDrop = rules.minDropPct?.[pk] ?? 1.0;

    if (
      tokSum > 0 &&
      drop >= minDrop &&
      seg.lastActivityMs > 0 &&
      nowMs - seg.lastActivityMs >= rules.settleMs &&
      nowMs - seg.lastPctChangeMs >= rules.stableMs
    ) {
      if (!seg.contaminated) {
        let dropWeeklyPct = null;
        if (seg.startWeeklyPct != null && wk && typeof wk.pct === 'number') {
          const prevWkMs = parseIsoMs(seg.startWeeklyResetTime);
          const curWkMs = parseIsoMs(wk.resetTime);
          const wkResetJumped =
            prevWkMs > 0 && curWkMs > 0 && curWkMs - prevWkMs > rules.resetShiftMs;
          if (!wkResetJumped && seg.startWeeklyPct >= wk.pct) {
            dropWeeklyPct = round4(seg.startWeeklyPct - wk.pct);
          }
        }
        pState.samples.push({
          startedAtMs: seg.startedAtMs,
          endedAtMs: nowMs,
          tIn: Math.round(seg.tIn),
          tCache: Math.round(seg.tCache),
          tOut: Math.round(seg.tOut),
          drop5hPct: drop,
          dropWeeklyPct,
        });
        if (pState.samples.length > rules.maxSamples) {
          pState.samples = pState.samples.slice(-rules.maxSamples);
        }
      }
      pState.segment = makeSegment(cur, wk, nowMs);
      dirty = true;
    }
  }

  saveState(st, nowMs, isFirstInit);
  return buildPublicSummary(st, nowMs);
}

export function setRateBaseline({ poolKey, baseline, nowMs = Date.now(), stateFile = RATE_SAMPLES_FILE } = {}) {
  if (!POOLS.includes(poolKey)) return false;
  const { st } = loadState(stateFile);
  st.pools[poolKey].baseline = baseline || null;
  dirty = true;
  saveState(st, nowMs, true);
  return true;
}

export function trimSamplesBefore({ poolKey, beforeMs, nowMs = Date.now(), stateFile = RATE_SAMPLES_FILE } = {}) {
  if (!POOLS.includes(poolKey)) return false;
  const { st } = loadState(stateFile);
  const cutoff = Number(beforeMs) || 0;
  st.pools[poolKey].samples = (st.pools[poolKey].samples || []).filter(
    (s) => Number(s?.endedAtMs) >= cutoff
  );
  dirty = true;
  saveState(st, nowMs, true);
  return true;
}

export function clearRateSamples({ poolKey = '', nowMs = Date.now(), stateFile = RATE_SAMPLES_FILE } = {}) {
  const { st } = loadState(stateFile);
  const targets = poolKey && POOLS.includes(poolKey) ? [poolKey] : POOLS;
  for (const pk of targets) {
    st.pools[pk] = emptyPoolRecord();
  }
  dirty = true;
  saveState(st, nowMs, true);
  return true;
}

export function readRateSamples({ nowMs = Date.now(), stateFile = RATE_SAMPLES_FILE } = {}) {
  const { st } = loadState(stateFile);
  return buildPublicSummary(st, nowMs);
}

export function clearRateSamplesCacheForTest() {
  state = null;
  dirty = false;
  lastFlushMs = 0;
  lastFileMtimeMs = -1;
}
