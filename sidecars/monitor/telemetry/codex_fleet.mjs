import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CODEX_BRIDGE_ACTIVE_FILE, CODEX_CATALOG_DB, CODEX_STATE_DB } from './contract.mjs';
import { parseCodexRolloutCached, extractTargetWorkdirFromText, stripSystemPromptHeader } from '../codex_rollout_parser.mjs';
import { recordModelFingerprint } from '../fingerprint_ledger.mjs';
import { aggregateStepsToTurns, computeConversationTurnMetrics } from '../turn_aggregator.mjs';
import { pickLatestCodexQuota } from '../quota/index.mjs';

export function readCodexBridgeActiveMap() {
  try {
    if (!existsSync(CODEX_BRIDGE_ACTIVE_FILE)) return {};
    return JSON.parse(readFileSync(CODEX_BRIDGE_ACTIVE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function getCodexFleetData(nowMs, { buildDiagSummaryTag } = {}) {
  const codexTasks = [];
  const codexParsedMap = new Map();
  const codexQuotaCandidates = [];

  if (!existsSync(CODEX_STATE_DB)) {
    return { codexTasks, codexParsedMap, codexQuota: null };
  }

  const bridgeActiveMap = readCodexBridgeActiveMap();
  const catalogTitles = new Map();
  const activeChatTurnIds = new Set();

  // Read catalog display titles & active_chat_turns from sqlite/codex.db
  if (existsSync(CODEX_CATALOG_DB)) {
    try {
      const catDb = new DatabaseSync(CODEX_CATALOG_DB, { open: true, readOnly: true });
      try {
        const tRows = catDb
          .prepare(
            "SELECT thread_id, display_title FROM local_thread_catalog WHERE host_id = 'local' ORDER BY rowid DESC LIMIT 30"
          )
          .all();
        for (const r of tRows) {
          if (r.thread_id && r.display_title) catalogTitles.set(r.thread_id, r.display_title);
        }
        const actRows = catDb.prepare('SELECT thread_id, observed_at_ms FROM active_chat_turns').all();
        for (const a of actRows) {
          if (a.thread_id && nowMs - (a.observed_at_ms || 0) < 300000) {
            activeChatTurnIds.add(a.thread_id);
          }
        }
      } finally {
        catDb.close();
      }
    } catch {
      // ignore catalog db lock/read errors
    }
  }

  let rows = [];
  try {
    const db = new DatabaseSync(CODEX_STATE_DB, { open: true, readOnly: true });
    try {
      rows = db
        .prepare(
          'SELECT id, rollout_path, cwd, model, reasoning_effort, tokens_used, updated_at, created_at, name, title, source, originator, agent_role, agent_nickname, attached_thread_parent_id FROM threads WHERE archived = 0 ORDER BY updated_at DESC LIMIT 15'
        )
        .all();
    } finally {
      db.close();
    }
  } catch {
    return { codexTasks, codexParsedMap, codexQuota: null };
  }

  for (const row of rows) {
    const threadId = row.id;
    const convKey = `codex:${threadId}`;
    const rollout = parseCodexRolloutCached(
      row.rollout_path,
      threadId,
      row.model || 'gpt-6.1-sol',
      row.reasoning_effort || 'medium'
    );

    if (rollout?.latestRateLimits) {
      codexQuotaCandidates.push({
        rateLimits: rollout.latestRateLimits,
        observedAtMs: rollout.latestRateLimitsMs || rollout.lastRecordMs || 0,
      });
    }

    const bridgeEntry = bridgeActiveMap[threadId] || null;
    const isBridgeRunning = Boolean(bridgeEntry && nowMs - (bridgeEntry.updatedAtMs || 0) < 240000);
    const isRolloutRunning = Boolean(
      rollout && rollout.hasUnclosedTurn && nowMs - rollout.lastRecordMs < 240000
    );
    const isDesktopTurnActive = activeChatTurnIds.has(threadId);
    const isRunning = isRolloutRunning || isBridgeRunning || isDesktopTurnActive;

    const mtimeMs = Math.max(
      (row.updated_at || 0) * 1000,
      rollout?.lastRecordMs || 0,
      bridgeEntry?.updatedAtMs || 0
    );

    const effectiveCwd =
      bridgeEntry?.workdir ||
      rollout?.targetWorkdir ||
      extractTargetWorkdirFromText(row.title) ||
      row.cwd ||
      '';
    const cleanCwd = String(effectiveCwd).replace(/^\\\\\?\\/, '');
    const workspaceLabel = basename(cleanCwd) || 'Codex';
    const rawTitle =
      row.name ||
      catalogTitles.get(threadId) ||
      bridgeEntry?.title ||
      stripSystemPromptHeader(row.title).slice(0, 72) ||
      threadId.slice(0, 8);

    let stateCode = 'IDLE';
    let stateLabel = '空闲就绪';
    let stateDetail = 'Codex 回合已完成';

    if (isRunning) {
      if (rollout?.pendingTool) {
        stateCode = 'TOOL_RUNNING';
        stateLabel = 'Codex 执行中';
        stateDetail = `正在执行: ${rollout.pendingTool}`;
      } else if (rollout?.lastEventKind === 'REASONING') {
        stateCode = 'THINKING';
        stateLabel = 'Codex 思考中';
        stateDetail = rollout.latestCommentary
          ? `进展: ${rollout.latestCommentary.slice(0, 80)}`
          : 'Codex 正在推理与规划下一步...';
      } else {
        stateCode = 'RUNNING';
        stateLabel = 'Codex 运行中';
        stateDetail =
          bridgeEntry?.lastDelta ||
          rollout?.latestCommentary ||
          rollout?.currentAction ||
          'Codex 正在活跃执行任务';
      }
    } else if (rollout?.latestCommentary) {
      stateDetail = `最后汇报: ${rollout.latestCommentary.slice(0, 90)}`;
    }

    const latestStep =
      rollout && rollout.steps.length > 0 ? rollout.steps[rollout.steps.length - 1] : null;
    const curModel = rollout?.curModel || row.model || 'gpt-6.1-sol';
    const curEffort = rollout?.curEffort || row.reasoning_effort || 'medium';
    const exactModelId = latestStep?.exactModelId || `${curModel}-${curEffort}`;
    const sigKeyHex = rollout?.summary?.sigKeyHex || '';
    const sigBytes = rollout?.summary?.sigBytes || 0;

    const fpCheck = recordModelFingerprint({
      convId: convKey,
      convTitle: rawTitle,
      responseModel: curModel,
      exactModelId,
      sigKeyHex,
      sigBytes,
      apiProvider: 'OPENAI_CODEX',
      stepCount: rollout?.steps?.length || 1,
    });

    const diagTag = buildDiagSummaryTag
      ? buildDiagSummaryTag(latestStep, rollout?.summary || {}, fpCheck)
      : { level: 'OK', code: 'HEALTHY', label: '✓ 正常', detail: '' };

    const contextUsed = latestStep?.contextUsed || 0;
    const maxContext = latestStep?.maxContext || 258400;
    const contextPct = maxContext > 0 ? +((contextUsed / maxContext) * 100).toFixed(1) : 0;

    const turnStartMs = rollout?.turnStartedAtMs || bridgeEntry?.startedAtMs || mtimeMs;
    const elapsedSec = isRunning
      ? Math.max(1, Math.floor((nowMs - turnStartMs) / 1000))
      : rollout?.lastTurnDurationSec || 0;

    const codexProgress = {
      threadId,
      isRunning,
      turnNumber: rollout?.turnCount || 1,
      stepCount: rollout?.stepCountInTurn || 0,
      cmdCount: rollout?.cmdCountInTurn || 0,
      fileChangeCount: rollout?.fileCountInTurn || 0,
      elapsedSec,
      latestCommentary: bridgeEntry?.lastDelta || rollout?.latestCommentary || '',
      currentAction: bridgeEntry?.currentAction || rollout?.currentAction || '',
      pendingTool: rollout?.pendingTool || '',
      recentActions: rollout?.recentActions || [],
      bridgePid: bridgeEntry?.pid || null,
    };

    const turns = aggregateStepsToTurns({
      convId: convKey,
      engine: 'CODEX',
      steps: rollout?.steps || [],
      codexTurns: rollout?.codexTurns || [],
      isConvRunning: isRunning,
      fallbackModelLabel: `Codex ${curModel} (${curEffort})`,
      fallbackExactModelId: exactModelId,
    });
    const turnMetrics = computeConversationTurnMetrics(turns, rollout?.steps || [], isRunning);

    if (rollout) {
      codexParsedMap.set(convKey, {
        ...rollout,
        title: rawTitle,
        workspaceLabel,
        stateCode,
        stateDetail,
        turns,
        turnMetrics,
      });
    }

    codexTasks.push({
      engine: 'CODEX',
      conversationId: convKey,
      rawThreadId: threadId,
      title: rawTitle,
      workspaceLabel,
      cwdPath: cleanCwd,
      isSubagent: Boolean(row.attached_thread_parent_id || row.agent_role),
      isArchived: false,
      subagentRole: row.agent_role || '',
      mtimeMs,
      stepCount: rollout?.steps?.length || 1,
      lastStepIndex: rollout?.steps?.length || 1,
      stateCode,
      stateLabel,
      stateDetail,
      isRunning,
      runningBgCount: 0,
      backgroundTasks: [],
      codexProgress,
      modelLabel: `Codex ${curModel} (${curEffort})`,
      exactModelId,
      requestedModelId: exactModelId,
      responseModel: curModel,
      modelTier: curEffort,
      apiProvider: 'OPENAI_CODEX',
      isRouteMismatch: false,
      sigKeyHex,
      sigBytes,
      fpStatus: fpCheck.status,
      fpBaselineKeyHex: fpCheck.baselineKeyHex || '',
      diagTag,
      sessionID: threadId,
      sessionDriftCount: 0,
      traceId: latestStep?.traceId || '',
      responseId: latestStep?.responseId || '',
      retries: latestStep?.retries || 0,
      totalRetries: rollout?.summary?.totalRetries || 0,
      thinkingRatioPct: latestStep?.thinkingRatioPct ?? 0,
      avgThinkingRatioPct: rollout?.summary?.avgThinkingRatioPct ?? 0,
      healthLevel: rollout?.summary?.healthLevel || 'OK',
      healthBadges: [],
      modelEnum: exactModelId,
      streamingTps: turnMetrics.currentTurn?.streamingTps || rollout?.summary?.headlineStreamingTps || 0,
      effectiveTps: turnMetrics.currentTurn?.effectiveTps || latestStep?.effectiveTps || 0,
      avgStreamingTps: turnMetrics.avgStreamingTps || rollout?.summary?.avgStreamingTps || 0,
      avgEffectiveTps: turnMetrics.avgEffectiveTps || rollout?.summary?.avgEffectiveTps || 0,
      ttftSec: latestStep?.ttftSec || 0,
      streamSec: latestStep?.streamSec || 0,
      outputTokens: latestStep?.outputTokens || 0,
      thinkingTokens: latestStep?.thinkingTokens || 0,
      responseTokens: latestStep?.responseTokens || 0,
      cacheHitRate: turnMetrics.currentTurn?.cacheHitRate ?? latestStep?.cacheHitRate ?? 0,
      avgCacheHitRate: turnMetrics.avgCacheHitRate ?? 0,
      cacheReadTokens: turnMetrics.currentTurn?.cacheReadTokens ?? latestStep?.cacheReadTokens ?? 0,
      totalCacheReadTokens: turnMetrics.totalCacheReadTokens || 0,
      contextUsed,
      maxContext,
      contextPct,
      totalOutputTokens: rollout?.summary?.totalOutputTokens || row.tokens_used || 0,
      totalAllTokens: turnMetrics.totalAllTokens || row.tokens_used || 0,
      totalInvocations: rollout?.summary?.totalInvocations || 1,
      isCurrentRunning: turnMetrics.isCurrentRunning,
      currentTurn: turnMetrics.currentTurn,
      codexRolloutComplete: Boolean(rollout?.isCompleteFromStart),
      turns,
    });
  }

  codexTasks.sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const codexQuota = pickLatestCodexQuota(codexQuotaCandidates);
  return { codexTasks, codexParsedMap, codexQuota };
}

export function linkAgyWithCodex(fleetTasks, codexTasks, nowMs) {
  for (const agyTask of fleetTasks) {
    if (agyTask.isSubagent) {
      continue;
    }
    const explicitIds = Array.isArray(agyTask.codexThreadIds) ? agyTask.codexThreadIds : [];
    let matchingCodex = null;
    let isExplicitMatch = false;
    if (explicitIds.length > 0) {
      for (const tid of explicitIds) {
        const found = codexTasks.find((ct) => ct.rawThreadId.toLowerCase() === tid.toLowerCase());
        if (found) {
          matchingCodex = found;
          isExplicitMatch = true;
          break;
        }
      }
    }
    // Workspace fallback ONLY matches actively running Codex tasks (never attach stale finished ones)
    if (!matchingCodex && agyTask.workspaceLabel && agyTask.workspaceLabel !== 'Global') {
      matchingCodex = codexTasks.find(
        (ct) =>
          ct.isRunning &&
          ct.workspaceLabel.toLowerCase() === agyTask.workspaceLabel.toLowerCase()
      );
    }
    // Only keep linkedCodex attached while Codex is running, or within 2 minutes of explicit completion
    const isFreshExplicitCompletion =
      isExplicitMatch && matchingCodex && nowMs - matchingCodex.mtimeMs < 2 * 60 * 1000;
    if (matchingCodex && matchingCodex.codexProgress && (matchingCodex.isRunning || isFreshExplicitCompletion)) {
      agyTask.linkedCodex = {
        conversationId: matchingCodex.conversationId,
        rawThreadId: matchingCodex.rawThreadId,
        title: matchingCodex.title,
        exactModelId: matchingCodex.exactModelId,
        stateLabel: matchingCodex.stateLabel,
        isRunning: matchingCodex.isRunning,
        mtimeMs: matchingCodex.mtimeMs,
        progress: matchingCodex.codexProgress,
      };
      // If AGY foreground turn finished/timed out while its delegated Codex task is still actively running,
      // promote AGY card to show active synergy!
      if (!agyTask.isRunning && agyTask.runningBgCount === 0 && matchingCodex.isRunning) {
        agyTask.stateCode = 'BG_RUNNING';
        agyTask.stateLabel = '协同 Codex 中';
        agyTask.stateDetail = `已委派 Codex (${matchingCodex.exactModelId}) 正在执行: ${matchingCodex.stateDetail}`;
      }
    }
  }
}

export async function navigateCodexDesktopThread(threadId) {
  const pipes = readdirSync('\\\\.\\pipe\\').filter((p) => p.startsWith('codex-app-tools-'));
  if (pipes.length === 0) {
    throw new Error('未检测到运行中的 Codex Desktop 命名管道');
  }
  const pipePath = `\\\\.\\pipe\\${pipes[0]}`;
  return new Promise((resolve, reject) => {
    const sock = createConnection(pipePath);
    const rpcMsg = {
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        arguments: { threadId },
        callerSource: 'codex',
        callId: `agy-nav-${Date.now()}`,
        hostId: 'local',
        namespace: 'codex_app',
        threadId,
        tool: 'navigate_to_codex_page',
        turnId: `agy-turn-${Date.now()}`,
      },
    };
    const payload = Buffer.from(JSON.stringify(rpcMsg), 'utf8');
    const frame = Buffer.alloc(4 + payload.length);
    frame.writeUInt32LE(payload.length, 0);
    payload.copy(frame, 4);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('连接 Codex Desktop 超时'));
    }, 3000);
    sock.on('connect', () => sock.write(frame));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length >= 4 + len) {
          clearTimeout(timer);
          sock.destroy();
          resolve(true);
        }
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export function stopCodexTurn(rawThreadId) {
  try {
    const map = readCodexBridgeActiveMap();
    const entry = map[rawThreadId];
    if (entry && entry.pid) {
      try {
        process.kill(entry.pid);
      } catch {}
    }
    delete map[rawThreadId];
    writeFileSync(CODEX_BRIDGE_ACTIVE_FILE, JSON.stringify(map, null, 2), 'utf8');
    return { ok: true, message: `已发送停止信号至 Codex 任务 (${rawThreadId.slice(0, 8)})` };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
