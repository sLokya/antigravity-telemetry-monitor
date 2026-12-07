import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRAIN_DIR,
  MONITOR_DIR,
  UI_SCRIPTS,
  callLsRpc,
  extractWorkspaceLabel,
  getSelectedModelFromState,
  readConversationTitle,
  readLiveHookState,
  resolveQuotaForModel,
} from './contract.mjs';
import { getModelCatalogMap, getUserQuotaGroups } from './ls_catalog.mjs';
import { buildDiagSummaryTag } from './diagnostics.mjs';
import { inspectTranscriptAndBgCandidates } from './transcript_inspector.mjs';
import { isBgStepUnresolved, resolveBackgroundTasks } from './bg_tasks.mjs';
import { getParsedConversationSteps } from './trajectory_steps.mjs';
import { resolveTaskWorkingState, promoteBgWorkingState } from './working_state.mjs';
import { getCodexFleetData, linkAgyWithCodex } from './codex_fleet.mjs';
import {
  FINGERPRINT_LEDGER_FILE,
  flushFingerprintLedger,
  loadFingerprintLedger,
  recordModelFingerprint,
} from '../fingerprint_ledger.mjs';
import { aggregateStepsToTurns, computeConversationTurnMetrics } from '../turn_aggregator.mjs';
import {
  getLocalQuotaEstimatesByConv,
  getPersistedTurnsForConversation,
  getRecentLocalQuotaEstimatesByPool,
  reconcileAndPersistHistory,
} from '../task_history_store.mjs';
import { buildRootMap, finalSelect, finalizeFleet, preselect } from '../fleet/index.mjs';
import { mergeCatalogQuotaFallback, updateQuotaTrackers } from '../quota/index.mjs';
import { getPluginUpdateStatus } from '../updater/index.mjs';

let lastTelemetryCallMs = 0;

export function getLastTelemetryCallMs() {
  return lastTelemetryCallMs;
}

export async function buildTelemetryPayload(requestedConvId) {
  const nowMs = Date.now();
  lastTelemetryCallMs = nowMs;
  const [modelCatalog, quotaGroups] = await Promise.all([
    getModelCatalogMap(),
    getUserQuotaGroups(),
  ]);
  mergeCatalogQuotaFallback(modelCatalog, quotaGroups);
  const selectedModelEnum = getSelectedModelFromState();
  const selectedModelInfo = modelCatalog.get(selectedModelEnum) || null;
  const hookState = readLiveHookState();

  // 1. Discover all active/recent trajectories from LS + disk
  const candidateMap = new Map();
  let lsTrajLoaded = false;
  try {
    const lsTraj = await callLsRpc('GetAllCascadeTrajectories', {});
    const summaries = lsTraj.trajectorySummaries || {};
    lsTrajLoaded = true;
    for (const [cid, info] of Object.entries(summaries)) {
      const mtimeMs = info.lastModifiedTime ? new Date(info.lastModifiedTime).getTime() : 0;
      const parentId = info.trajectoryMetadata?.parentConversationId || '';
      const subagentRole = info.trajectoryMetadata?.subagentSpec?.role || '';
      const subagentType =
        info.trajectoryMetadata?.subagentSpec?.typeName ||
        info.trajectoryMetadata?.agentScript?.name ||
        '';
      candidateMap.set(cid, {
        conversationId: cid,
        title: info.annotations?.title || info.summary || readConversationTitle(cid),
        lsStatus: info.status || 'CASCADE_RUN_STATUS_IDLE',
        stepCount: info.stepCount || 0,
        mtimeMs,
        workspaceLabel: extractWorkspaceLabel(info.workspaces),
        parentConversationId: parentId,
        isSubagent: Boolean(parentId || subagentRole || subagentType),
        isArchived: false,
        subagentRole,
        subagentType,
      });
    }
  } catch {
    // fallback to disk scan if GetAllCascadeTrajectories fails
  }

  try {
    if (existsSync(BRAIN_DIR)) {
      const entries = readdirSync(BRAIN_DIR, { withFileTypes: true });
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        const cid = d.name;
        const transcriptPath = join(BRAIN_DIR, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(transcriptPath)) continue;
        const st = statSync(transcriptPath);
        if (candidateMap.has(cid)) {
          const existing = candidateMap.get(cid);
          if (st.mtimeMs > existing.mtimeMs) existing.mtimeMs = st.mtimeMs;
        } else {
          candidateMap.set(cid, {
            conversationId: cid,
            title: readConversationTitle(cid),
            lsStatus: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: 0,
            mtimeMs: st.mtimeMs,
            workspaceLabel: 'Local',
            parentConversationId: '',
            isSubagent: false,
            isArchived: lsTrajLoaded,
            subagentRole: '',
          });
        }
      }
    }
  } catch {
    // ignore disk scan errors
  }

  const candidates = Array.from(candidateMap.values());
  const rootMap = buildRootMap(candidates, BRAIN_DIR);

  // Pre-select roots + their active/recent subagent children
  const initialCandidates = preselect(candidates, rootMap.rootOf);

  const enrichedCandidates = initialCandidates.map((item) => {
    const transcriptInfo = inspectTranscriptAndBgCandidates(item.conversationId);
    if (transcriptInfo && transcriptInfo.mtimeMs > item.mtimeMs) {
      item.mtimeMs = transcriptInfo.mtimeMs;
    }
    const bgCands = (transcriptInfo?.bgCandidates || []).filter((c) => !c.transcriptFinished && !c.isDaemon);
    const unresolvedBgCount = bgCands.filter((c) => isBgStepUnresolved(item.conversationId, c.stepIndex)).length;
    const isRecentEnoughForBg = nowMs - item.mtimeMs < 6 * 3600 * 1000;
    return {
      ...item,
      transcriptInfo,
      hasUnclosedBg: isRecentEnoughForBg && unresolvedBgCount > 0,
    };
  });

  const sortedCandidates = finalSelect(enrichedCandidates, rootMap.rootOf);

  const fleetTasks = await Promise.all(
    sortedCandidates.map(async (item) => {
      const transcriptInfo = item.transcriptInfo;
      const [parsed, backgroundTasks] = await Promise.all([
        getParsedConversationSteps(
          item.conversationId,
          item.stepCount || transcriptInfo?.totalSteps || 0,
          item.mtimeMs,
          modelCatalog,
          selectedModelEnum,
          quotaGroups
        ),
        resolveBackgroundTasks(item.conversationId, transcriptInfo?.bgCandidates || [], nowMs),
      ]);

      const latestStep = parsed.steps.length > 0 ? parsed.steps[parsed.steps.length - 1] : null;
      const workState = resolveTaskWorkingState(
        item.conversationId,
        item.lsStatus,
        transcriptInfo,
        hookState,
        nowMs
      );
      const {
        stateCode: finalStateCode,
        stateLabel: finalStateLabel,
        stateDetail: finalStateDetail,
        runningBgCount,
        runningDaemonCount,
      } = promoteBgWorkingState(workState, backgroundTasks);

      const contextUsed = latestStep?.contextUsed || 0;
      const maxContext = latestStep?.maxContext || 256000;
      const contextPct = maxContext > 0 ? +((contextUsed / maxContext) * 100).toFixed(1) : 0;

      const resolvedExactId =
        latestStep?.exactModelId ||
        selectedModelInfo?.modelId ||
        latestStep?.responseModel ||
        '--';
      const resolvedResponseModel = latestStep?.responseModel || '--';
      const sigKeyHex = parsed.summary.sigKeyHex || '';
      const sigBytes = parsed.summary.sigBytes || 0;
      const apiProvider = latestStep?.apiProvider || '--';
      const stepCount = item.stepCount || transcriptInfo?.totalSteps || 0;

      const fpCheck = recordModelFingerprint({
        convId: item.conversationId,
        convTitle: item.title,
        responseModel: resolvedResponseModel,
        exactModelId: resolvedExactId,
        sigKeyHex,
        sigBytes,
        apiProvider,
        stepCount,
      });

      const diagTag = buildDiagSummaryTag(latestStep, parsed.summary, fpCheck);
      const agyTurns = aggregateStepsToTurns({
        convId: item.conversationId,
        engine: 'AGY',
        steps: parsed.steps,
        userTurns: transcriptInfo?.userTurns || [],
        wakeTurns: transcriptInfo?.wakeTurns || [],
        firstCreatedAtMs: transcriptInfo?.firstCreatedAtMs || 0,
        isConvRunning: workState.isRunning,
        fallbackModelLabel: latestStep?.modelLabel || selectedModelInfo?.label || 'Auto',
        fallbackExactModelId: resolvedExactId,
      });
      const turnMetrics = computeConversationTurnMetrics(
        agyTurns,
        parsed.steps,
        workState.isRunning
      );

      return {
        engine: 'AGY',
        conversationId: item.conversationId,
        parentConversationId: item.parentConversationId || '',
        title: item.title,
        workspaceLabel: item.workspaceLabel,
        isSubagent: item.isSubagent,
        isArchived: Boolean(item.isArchived),
        subagentRole: item.subagentRole,
        subagentType: item.subagentType || '',
        mtimeMs: item.mtimeMs,
        stepCount,
        lastStepIndex: transcriptInfo?.lastStepIndex ?? null,
        stateCode: finalStateCode,
        stateLabel: finalStateLabel,
        stateDetail: finalStateDetail,
        isRunning: workState.isRunning,
        runningBgCount,
        runningDaemonCount,
        codexThreadIds: transcriptInfo?.codexThreadIds || [],
        backgroundTasks,
        codexProgress: null,
        linkedCodex: null,
        modelLabel: latestStep?.modelLabel || selectedModelInfo?.label || 'Auto',
        exactModelId: resolvedExactId,
        requestedModelId: latestStep?.requestedModelId || selectedModelInfo?.modelId || '--',
        responseModel: resolvedResponseModel,
        execModelId: latestStep?.execModelId || '',
        execModelLabel: latestStep?.execModelLabel || '',
        modelTier: latestStep?.modelTier || selectedModelInfo?.tier || '',
        modelDescription: latestStep?.modelDescription || selectedModelInfo?.tagDescription || '',
        apiProvider,
        isRouteMismatch: Boolean(latestStep?.isRouteMismatch),
        sigKeyHex,
        sigBytes,
        fpStatus: fpCheck.status,
        fpBaselineKeyHex: fpCheck.baselineKeyHex || '',
        diagTag,
        sessionID: latestStep?.sessionID || '',
        sessionDriftCount: parsed.summary.sessionDriftCount || 0,
        traceId: latestStep?.traceId || '',
        responseId: latestStep?.responseId || '',
        retries: latestStep?.retries || 0,
        totalRetries: parsed.summary.totalRetries || 0,
        thinkingRatioPct: latestStep?.thinkingRatioPct ?? 0,
        avgThinkingRatioPct: parsed.summary.avgThinkingRatioPct ?? 0,
        healthLevel: parsed.summary.healthLevel || 'OK',
        healthBadges: parsed.summary.healthBadges || [],
        modelEnum: latestStep?.modelEnum || selectedModelEnum || '--',
        streamingTps: turnMetrics.currentTurn?.streamingTps || 0,
        effectiveTps: turnMetrics.currentTurn?.effectiveTps || 0,
        avgStreamingTps: turnMetrics.avgStreamingTps || parsed.summary.avgStreamingTps || 0,
        avgEffectiveTps: turnMetrics.avgEffectiveTps || parsed.summary.avgEffectiveTps || 0,
        ttftSec: latestStep?.ttftSec || 0,
        streamSec: latestStep?.streamSec || 0,
        outputTokens: latestStep?.outputTokens || 0,
        thinkingTokens: latestStep?.thinkingTokens || 0,
        responseTokens: latestStep?.responseTokens || 0,
        cacheHitRate: turnMetrics.currentTurn?.cacheHitRate ?? 0,
        avgCacheHitRate: turnMetrics.avgCacheHitRate ?? 0,
        cacheReadTokens: turnMetrics.currentTurn?.cacheReadTokens ?? 0,
        totalCacheReadTokens: turnMetrics.totalCacheReadTokens || 0,
        contextUsed,
        maxContext,
        contextPct,
        totalOutputTokens: parsed.summary.totalOutputTokens || 0,
        totalAllTokens: turnMetrics.totalAllTokens || 0,
        totalInvocations: parsed.summary.totalInvocations || 0,
        isCurrentRunning: turnMetrics.isCurrentRunning,
        currentTurn: turnMetrics.currentTurn,
        turns: agyTurns,
      };
    })
  );

  // Fetch local OpenAI Codex Desktop / CLI tasks and live progress
  const { codexTasks, codexParsedMap, codexQuota } = getCodexFleetData(nowMs, { buildDiagSummaryTag });
  if (codexQuota) {
    quotaGroups.codex = codexQuota;
  }

  // Cross-link Antigravity conversations with ACTIVE (or just-finished) Codex sessions
  linkAgyWithCodex(fleetTasks, codexTasks, nowMs);

  // Combine AGY tasks + top 12 Codex tasks into unified fleetTasks list
  const combinedFleet = [...fleetTasks, ...codexTasks.slice(0, 12)];

  // Reconcile per-turn history & local token-weighted quota estimates
  reconcileAndPersistHistory({ fleetTasks: combinedFleet, nowMs });

  // Track unexplained account quota drops & solo calibration window
  const localConvEstimates = getLocalQuotaEstimatesByConv();
  const recentLocalSpendByPool = getRecentLocalQuotaEstimatesByPool(nowMs);
  const activeModelByPool = {};
  for (const t of combinedFleet) {
    const pk = t.engine === 'CODEX'
      ? 'codex'
      : /claude|sonnet|opus|gpt/i.test(`${t.exactModelId || ''} ${t.modelLabel || ''}`)
        ? '3p'
        : 'gemini';
    if (!activeModelByPool[pk] && t.exactModelId && t.exactModelId !== '--') {
      activeModelByPool[pk] = t.exactModelId;
    }
  }
  const { familyQuotaUsage, quotaCalibration } = updateQuotaTrackers({
    quotaGroups,
    codexQuota,
    localConvEstimates,
    recentLocalSpendByPool,
    activeModelByPool,
    nowMs,
  });

  // Nest subagents/swarm workers into roots, merge totals, and apply dismiss state
  const { roots, byId } = finalizeFleet({ tasks: combinedFleet, rootMap, nowMs });

  flushFingerprintLedger(false);
  const fpLedger = loadFingerprintLedger();

  const runningTasksCount = combinedFleet.filter((t) => t.isRunning).length;
  const runningCodexCount = codexTasks.filter((t) => t.isRunning).length;
  const runningBgTasksCount = fleetTasks.reduce((acc, t) => acc + (t.runningBgCount || 0), 0);

  const activeConvId =
    requestedConvId && requestedConvId !== 'auto'
      ? requestedConvId
      : roots[0]?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';

  const isCodexTarget = String(activeConvId).startsWith('codex:');
  const codexTargetParsed = isCodexTarget ? codexParsedMap.get(activeConvId) : null;

  const targetTranscript =
    !isCodexTarget && activeConvId ? inspectTranscriptAndBgCandidates(activeConvId) : null;
  const targetCandidate = !isCodexTarget ? candidateMap.get(activeConvId) : null;
  const targetParsed = isCodexTarget
    ? codexTargetParsed || { steps: [], summary: {} }
    : activeConvId
      ? await getParsedConversationSteps(
          activeConvId,
          targetCandidate?.stepCount || targetTranscript?.totalSteps || 0,
          targetCandidate?.mtimeMs || targetTranscript?.mtimeMs || 0,
          modelCatalog,
          selectedModelEnum,
          quotaGroups
        )
      : { steps: [], summary: {} };

  const targetWorkState = isCodexTarget
    ? {
        stateCode: codexTargetParsed?.stateCode || 'IDLE',
        stateDetail: codexTargetParsed?.stateDetail || 'Codex 会话详情',
      }
    : resolveTaskWorkingState(
        activeConvId,
        targetCandidate?.lsStatus || 'CASCADE_RUN_STATUS_IDLE',
        targetTranscript,
        hookState,
        nowMs
      );

  const latestStep =
    targetParsed.steps.length > 0 ? targetParsed.steps[targetParsed.steps.length - 1] : null;

  const selectedResolvedQuota = resolveQuotaForModel(
    selectedModelInfo?.label || selectedModelEnum,
    selectedModelInfo,
    quotaGroups
  );

  const selectedFleetTask = byId.get(activeConvId) || null;
  let activeTurns = selectedFleetTask?.turns || null;
  if (!activeTurns && activeConvId) {
    const computedTurns = aggregateStepsToTurns({
      convId: activeConvId,
      engine: isCodexTarget ? 'CODEX' : 'AGY',
      steps: targetParsed.steps || [],
      userTurns: targetTranscript?.userTurns || [],
      wakeTurns: targetTranscript?.wakeTurns || [],
      firstCreatedAtMs: targetTranscript?.firstCreatedAtMs || 0,
      codexTurns: codexTargetParsed?.codexTurns || [],
      isConvRunning: Boolean(targetWorkState.stateCode && targetWorkState.stateCode !== 'IDLE'),
      fallbackModelLabel: latestStep?.modelLabel || selectedModelInfo?.label || 'Auto',
      fallbackExactModelId: latestStep?.exactModelId || selectedModelInfo?.modelId || '--',
    });
    const persisted = getPersistedTurnsForConversation(activeConvId);
    if (persisted.length > 0) {
      const pMap = new Map(persisted.map((pt) => [pt.turnId, pt]));
      activeTurns = computedTurns.map((ct) => {
        const pt = pMap.get(ct.turnId);
        return pt?.quotaUsage ? { ...ct, quotaUsage: pt.quotaUsage } : ct;
      });
    } else {
      activeTurns = computedTurns;
    }
  }
  const activeTurnMetrics = computeConversationTurnMetrics(
    activeTurns || [],
    targetParsed.steps || [],
    Boolean(selectedFleetTask?.isRunning || (targetWorkState.stateCode && targetWorkState.stateCode !== 'IDLE'))
  );

  // Strip heavy per-turn step arrays from fleetTasks items (full turns live on top-level `turns` for activeConvId)
  const sanitizedFleet = roots.map((t) => {
    const { turns: _dropTurns, currentTurn, ...rest } = t;
    let compactCurrent = null;
    if (currentTurn) {
      const { steps: _dropSteps, ...ctRest } = currentTurn;
      compactCurrent = ctRest;
    }
    return {
      ...rest,
      currentTurn: compactCurrent,
      totalTurnsCount: t.totalTurnsCount || (Array.isArray(_dropTurns) ? _dropTurns.length : 0),
    };
  });

  let uiMtimeVer = 10;
  try {
    let maxMt = 0;
    for (const f of ['index.html', ...UI_SCRIPTS]) {
      const fp = join(MONITOR_DIR, f);
      if (existsSync(fp)) maxMt = Math.max(maxMt, statSync(fp).mtimeMs);
    }
    uiMtimeVer = Math.floor(maxMt / 1000) || 10;
  } catch {}

  return {
    uiVersion: uiMtimeVer,
    timestampMs: nowMs,
    activeConversationId: activeConvId,
    activeConversationTitle: isCodexTarget
      ? `[Codex] ${codexTargetParsed?.title || activeConvId}`
      : targetCandidate?.title ||
        (activeConvId ? readConversationTitle(activeConvId) : 'No Active Session'),
    liveStatus: targetWorkState.stateCode,
    liveDetail: targetWorkState.stateDetail,
    fleetOverview: {
      runningTasksCount,
      runningCodexCount,
      runningBgTasksCount,
      totalTrackedTasks: roots.length,
      totalCodexTasks: codexTasks.length,
    },
    familyQuotaUsage,
    quotaCalibration,
    pluginUpdate: getPluginUpdateStatus(),
    fingerprintLedger: {
      filePath: FINGERPRINT_LEDGER_FILE,
      updatedAtMs: fpLedger.updatedAtMs,
      baselines: Object.values(fpLedger.baselines),
      unackedCount: fpLedger.events.filter((e) => !e.acknowledged).length,
      events: fpLedger.events.slice(0, 15),
    },
    fleetTasks: sanitizedFleet,
    quotaGroups,
    codexQuota,
    selectedModel: {
      modelEnum: selectedModelEnum,
      label: selectedModelInfo?.label || selectedModelEnum || 'Auto',
      quotaRemainingFraction:
        selectedResolvedQuota.fiveHour?.remainingFraction ??
        selectedModelInfo?.remainingFraction ??
        null,
      quotaResetTime:
        selectedResolvedQuota.fiveHour?.resetTime ?? selectedModelInfo?.resetTime ?? null,
      quotaWeeklyRemainingFraction: selectedResolvedQuota.weekly?.remainingFraction ?? null,
      quotaWeeklyResetTime: selectedResolvedQuota.weekly?.resetTime ?? null,
    },
    latest: latestStep,
    summary: {
      ...(targetParsed.summary || {}),
      avgCacheHitRate:
        selectedFleetTask?.sessionTotals?.cacheHitRate ?? activeTurnMetrics.avgCacheHitRate,
      totalCacheReadTokens:
        selectedFleetTask?.sessionTotals?.cacheReadTokens ?? activeTurnMetrics.totalCacheReadTokens,
      totalAllTokens:
        selectedFleetTask?.sessionTotals?.totalTokens ?? activeTurnMetrics.totalAllTokens,
      sessionTotals: selectedFleetTask?.sessionTotals || null,
      subagents: selectedFleetTask?.subagents || [],
      isCurrentRunning: activeTurnMetrics.isCurrentRunning,
      currentTurn: activeTurnMetrics.currentTurn
        ? (() => {
            const { steps: _s, ...ct } = activeTurnMetrics.currentTurn;
            return ct;
          })()
        : null,
    },
    turns: (activeTurns || []).map((tr) =>
      Array.isArray(tr.steps) && tr.steps.length > 25 ? { ...tr, steps: tr.steps.slice(-25) } : tr
    ),
    steps: targetParsed.steps.slice(-25),
  };
}
