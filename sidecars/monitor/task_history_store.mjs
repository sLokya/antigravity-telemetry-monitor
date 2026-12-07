import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { emptyTotals, turnToTotals, addTotals } from './usage_contract.mjs';
import { estimateTurnQuotaUsage, estimateTotalsQuotaUsage } from './quota/index.mjs';

const HOME = homedir();
const SCRATCH_DIR = join(HOME, '.gemini', 'antigravity', 'scratch');
export const TASK_HISTORY_FILE = join(SCRATCH_DIR, 'telemetry_task_history.json');

const MAX_CONVERSATIONS = 250;
const MAX_TURNS_PER_CONV = 80;
const FLUSH_INTERVAL_MS = 3000;

let inMemoryStore = null;
let storeDirty = false;
let lastFlushMs = 0;
let lastProtectedIds = new Set();

function loadStore() {
  if (inMemoryStore) return inMemoryStore;
  try {
    if (existsSync(TASK_HISTORY_FILE)) {
      const parsed = JSON.parse(readFileSync(TASK_HISTORY_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && parsed.conversations) {
        inMemoryStore = {
          version: 2,
          updatedAtMs: parsed.updatedAtMs || Date.now(),
          conversations: parsed.conversations,
        };
        return inMemoryStore;
      }
    }
  } catch {
    // fallback to fresh store
  }
  inMemoryStore = {
    version: 2,
    updatedAtMs: Date.now(),
    conversations: {},
  };
  return inMemoryStore;
}

function pruneStore(store, protectedIds = lastProtectedIds) {
  const entries = Object.entries(store.conversations || {});
  if (entries.length <= MAX_CONVERSATIONS) return;

  const limit = Math.max(MAX_CONVERSATIONS, protectedIds?.size || 0);
  const kept = {};
  const remaining = [];

  for (const [cid, conv] of entries) {
    if (protectedIds && protectedIds.has(cid)) {
      kept[cid] = conv;
    } else {
      remaining.push([cid, conv]);
    }
  }

  remaining.sort((a, b) => (b[1]?.updatedAtMs || 0) - (a[1]?.updatedAtMs || 0));
  const slotsLeft = Math.max(0, limit - Object.keys(kept).length);
  for (const [cid, conv] of remaining.slice(0, slotsLeft)) {
    kept[cid] = conv;
  }
  store.conversations = kept;
}

export function flushTaskHistory(force = false) {
  if (!inMemoryStore) return;
  const now = Date.now();
  if (!force && (!storeDirty || now - lastFlushMs < FLUSH_INTERVAL_MS)) return;
  try {
    if (!existsSync(SCRATCH_DIR)) {
      mkdirSync(SCRATCH_DIR, { recursive: true });
    }
    pruneStore(inMemoryStore);
    inMemoryStore.updatedAtMs = now;
    writeFileSync(TASK_HISTORY_FILE, JSON.stringify(inMemoryStore, null, 2), 'utf-8');
    storeDirty = false;
    lastFlushMs = now;
  } catch {
    // ignore disk write errors
  }
}

function stripHeavyStepsForArchive(turn) {
  const { steps, quotaTrack: _dropTrack, ...rest } = turn;
  return {
    ...rest,
    steps: Array.isArray(steps) ? steps.slice(-25) : [],
  };
}

function toPublicTurn(t) {
  const { quotaTrack: _dropTrack, ...cleanTurn } = t;
  return {
    ...cleanTurn,
    quotaUsage: estimateTurnQuotaUsage(cleanTurn),
  };
}

function toPublicPrunedTotals(prunedTotals) {
  if (!prunedTotals || typeof prunedTotals !== 'object') return null;
  const cloned = addTotals(prunedTotals);
  cloned.quotaUsage = estimateTotalsQuotaUsage(cloned);
  return cloned;
}

export function reconcileAndPersistHistory({ fleetTasks = [], nowMs = Date.now() }) {
  const store = loadStore();
  lastProtectedIds = new Set(fleetTasks.map((t) => t?.conversationId).filter(Boolean));

  for (const task of fleetTasks) {
    const cid = task.conversationId;
    if (!cid) continue;

    let convRec = store.conversations[cid];
    if (!convRec) {
      convRec = {
        conversationId: cid,
        title: task.title || cid.slice(0, 8),
        engine: task.engine || 'AGY',
        workspaceLabel: task.workspaceLabel || 'Local',
        parentConversationId: task.parentConversationId || '',
        subagentRole: task.subagentRole || '',
        updatedAtMs: task.mtimeMs || nowMs,
        prunedTotals: null,
        turns: [],
      };
      store.conversations[cid] = convRec;
      storeDirty = true;
    } else {
      convRec.title = task.title || convRec.title;
      convRec.engine = task.engine || convRec.engine;
      convRec.workspaceLabel = task.workspaceLabel || convRec.workspaceLabel;
      convRec.updatedAtMs = Math.max(convRec.updatedAtMs || 0, task.mtimeMs || nowMs);
      if (task.parentConversationId && task.parentConversationId !== convRec.parentConversationId) {
        convRec.parentConversationId = task.parentConversationId;
        storeDirty = true;
      }
      if (task.subagentRole && task.subagentRole !== convRec.subagentRole) {
        convRec.subagentRole = task.subagentRole;
        storeDirty = true;
      }
    }

    const existingMap = new Map();
    for (const pt of convRec.turns || []) {
      if (pt?.turnId) existingMap.set(pt.turnId, pt);
    }

    const incomingTurns = Array.isArray(task.turns) ? task.turns : [];
    const seenIncoming = new Set();
    let mergedOrder = [];

    for (let tIdx = 0; tIdx < incomingTurns.length; tIdx++) {
      const inc = incomingTurns[tIdx];
      if (!inc?.turnId) continue;
      const prev = existingMap.get(inc.turnId);
      const estimatedQuota = estimateTurnQuotaUsage(inc);

      if (
        !prev ||
        prev.quotaTrack ||
        prev.totalTokens !== inc.totalTokens ||
        prev.status !== inc.status ||
        prev.stepCount !== inc.stepCount ||
        (!prev.byModel && Array.isArray(inc.byModel))
      ) {
        storeDirty = true;
      }

      const merged = stripHeavyStepsForArchive({
        ...inc,
        quotaUsage: estimatedQuota,
      });

      existingMap.set(inc.turnId, merged);
      if (!seenIncoming.has(inc.turnId)) {
        seenIncoming.add(inc.turnId);
        mergedOrder.push(inc.turnId);
      } else {
        storeDirty = true;
      }
    }

    // Keep archived older turns only when live rollout is incomplete/missing;
    // when a Codex rollout was parsed completely from byte 0, incomingTurns are authoritative.
    const legacyWholeId = `${cid}:t-1`;
    const prevHasStepTurn =
      task.engine !== 'CODEX' &&
      (convRec.turns || []).some((pt) => pt?.turnId && pt.turnId.includes(':step:'));
    const incomingIsOnlyLegacyWhole =
      task.engine !== 'CODEX' && mergedOrder.length === 1 && mergedOrder[0] === legacyWholeId;
    if (prevHasStepTurn && incomingIsOnlyLegacyWhole) {
      mergedOrder = [];
      storeDirty = true;
    }

    const liveIdSet = new Set(mergedOrder);
    const hasCompleteCodexRollout =
      task.engine === 'CODEX' && Boolean(task.codexRolloutComplete) && mergedOrder.length > 0;
    const hasStepTurn =
      prevHasStepTurn || (task.engine !== 'CODEX' && mergedOrder.some((id) => id.includes(':step:')));
    const archivedOlder = hasCompleteCodexRollout
      ? []
      : (() => {
          const archivedMap = new Map();
          for (const pt of convRec.turns || []) {
            if (!pt?.turnId || liveIdSet.has(pt.turnId)) continue;
            if (hasStepTurn && pt.turnId === legacyWholeId) {
              storeDirty = true;
              continue;
            }
            if (archivedMap.has(pt.turnId)) {
              storeDirty = true;
            }
            archivedMap.set(
              pt.turnId,
              stripHeavyStepsForArchive({
                ...pt,
                isRunning: false,
                status: pt.status === 'RUNNING' ? 'DONE' : pt.status,
                quotaUsage: estimateTurnQuotaUsage(pt),
              })
            );
          }
          return Array.from(archivedMap.values());
        })();
    if (hasCompleteCodexRollout && (convRec.turns || []).some((pt) => pt?.turnId && !liveIdSet.has(pt.turnId))) {
      storeDirty = true;
    }

    const combinedAll = [
      ...archivedOlder,
      ...mergedOrder.map((id) => existingMap.get(id)),
    ];
    if (combinedAll.length > MAX_TURNS_PER_CONV) {
      const overflow = combinedAll.slice(0, combinedAll.length - MAX_TURNS_PER_CONV);
      const overflowTotals = overflow.map((t) => turnToTotals(toPublicTurn(t)));
      convRec.prunedTotals = toPublicPrunedTotals(
        addTotals(toPublicPrunedTotals(convRec.prunedTotals) || emptyTotals(), ...overflowTotals)
      );
      storeDirty = true;
    }
    convRec.turns = combinedAll.slice(-MAX_TURNS_PER_CONV);

    const publicTurns = convRec.turns.map(toPublicTurn);
    task.turns = publicTurns;
    if (publicTurns.length > 0) {
      task.currentTurn = publicTurns[publicTurns.length - 1];
    }
    task.totalTurnsCount = publicTurns.length + (convRec.prunedTotals?.turnsCount || 0);
  }

  flushTaskHistory(false);
}

export function getConversationRecord(convId) {
  const store = loadStore();
  const convRec = store.conversations?.[convId];
  if (!convRec) return null;
  const publicTurns = Array.isArray(convRec.turns) ? convRec.turns.map(toPublicTurn) : [];
  return {
    conversationId: convRec.conversationId || convId,
    title: convRec.title || '',
    engine: convRec.engine || 'AGY',
    parentConversationId: convRec.parentConversationId || '',
    subagentRole: convRec.subagentRole || '',
    updatedAtMs: convRec.updatedAtMs || 0,
    prunedTotals: toPublicPrunedTotals(convRec.prunedTotals),
    turns: publicTurns,
  };
}

export function getPersistedTurnsForConversation(convId) {
  return getConversationRecord(convId)?.turns || [];
}

function accumulateQuotaByPool(acc, quotaUsage) {
  const byPool = quotaUsage?.byPool;
  if (!byPool || typeof byPool !== 'object') return;
  for (const [pk, b] of Object.entries(byPool)) {
    if (!b || typeof b !== 'object') continue;
    const h5 = Number(b.fiveHourUsedPctRaw ?? b.fiveHourUsedPct) || 0;
    const wk = Number(b.weeklyUsedPctRaw ?? b.weeklyUsedPct) || 0;
    const wTok = Number(b.weightedTokens) || 0;
    const tIn = Number(b.eqInputTokens) || 0;
    const tCache = Number(b.eqCacheReadTokens) || 0;
    const tOut = Number(b.eqOutputTokens) || 0;
    if (h5 <= 0 && wk <= 0 && wTok <= 0 && tIn <= 0 && tCache <= 0 && tOut <= 0) continue;
    if (!acc[pk]) acc[pk] = { h5: 0, wk: 0, wTok: 0, tIn: 0, tCache: 0, tOut: 0 };
    acc[pk].h5 += h5;
    acc[pk].wk += wk;
    acc[pk].wTok += wTok;
    acc[pk].tIn += tIn;
    acc[pk].tCache += tCache;
    acc[pk].tOut += tOut;
  }
}

export function getLocalQuotaEstimatesByConv() {
  const store = loadStore();
  const out = {};
  for (const [cid, convRec] of Object.entries(store.conversations || {})) {
    if (!convRec || typeof convRec !== 'object') continue;
    const acc = {};
    if (convRec.prunedTotals) {
      accumulateQuotaByPool(acc, estimateTotalsQuotaUsage(convRec.prunedTotals));
    }
    let minStarted = Infinity;
    for (const t of convRec.turns || []) {
      accumulateQuotaByPool(acc, estimateTurnQuotaUsage(t));
      const s = Number(t?.startedAtMs) || 0;
      if (s > 0 && s < minStarted) minStarted = s;
    }
    if (Object.keys(acc).length > 0) {
      const firstActivityMs = convRec.prunedTotals
        ? 0
        : Number.isFinite(minStarted)
          ? minStarted
          : Number(convRec.updatedAtMs) || 0;
      out[cid] = { pools: acc, firstActivityMs };
    }
  }
  return out;
}

export function getRecentLocalQuotaEstimatesByPool(nowMs = Date.now(), windowMs = 12 * 60 * 1000) {
  const store = loadStore();
  const cutoffMs = nowMs - windowMs;
  const byPool = {};
  for (const convRec of Object.values(store.conversations || {})) {
    if (!convRec || typeof convRec !== 'object') continue;
    const convUpdatedMs = Number(convRec.updatedAtMs) || 0;
    if (convUpdatedMs < cutoffMs) continue;
    for (const t of convRec.turns || []) {
      const turnTs = Math.max(Number(t.completedAtMs) || 0, Number(t.startedAtMs) || 0, convUpdatedMs);
      if (turnTs < cutoffMs) continue;
      accumulateQuotaByPool(byPool, estimateTurnQuotaUsage(t));
    }
  }
  return byPool;
}
