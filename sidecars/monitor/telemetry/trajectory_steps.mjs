import { callLsRpc, parseDurationSec, resolveQuotaForModel } from './contract.mjs';
import { isResponseModelMismatched, decodeThinkingSignatureFingerprint } from '../fingerprint_ledger.mjs';

const sigStepCache = new Map();
const trajectoryMetaCache = new Map();

export function classifyRetryEntry(r) {
  if (!r || (!r.retryReason && !r.error && !r.waitTime)) return 'NONE';
  const reason = String(r.retryReason || '');
  const err = String(r.error || '');
  if (reason.includes('NON_RECOVERABLE') || /canceled by user|context canceled/i.test(err)) {
    return 'USER_CANCEL';
  }
  if (/429|resource_exhausted|rate.?limit|quota|too many requests|overloaded|529|capacity/i.test(err)) {
    return 'RATE_LIMIT';
  }
  if (
    /eof|wsasend|wsarecv|127\.0\.0\.1|connection.*closed|reset by peer|stream idle timeout|deadline exceeded|timeout|unreachable|broken pipe/i.test(
      err
    )
  ) {
    return 'NET_EOF';
  }
  return 'RATE_LIMIT';
}

export async function getParsedConversationSteps(
  convId,
  stepHint,
  mtimeMs,
  modelCatalog,
  selectedModelEnum,
  quotaGroups
) {
  const now = Date.now();
  const isRecentlyActive = now - mtimeMs < 15000;
  const cacheTtlMs = isRecentlyActive ? 4000 : 120000;
  const cached = trajectoryMetaCache.get(convId);
  if (
    cached &&
    cached.stepCount === stepHint &&
    Math.abs(cached.mtimeMs - mtimeMs) < 500 &&
    now - cached.fetchedAt < cacheTtlMs
  ) {
    return cached;
  }

  let steps = [];
  let latestSigInfo = null;
  let latestStopReason = '';
  try {
    const genRes = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: convId,
    });
    const rawList = genRes.generatorMetadata || [];

    // Fetch cryptographic thinkingSignature from the latest planner/tool steps in LS (cached per stepIdx)
    if (rawList.length > 0) {
      const lastEntry = rawList[rawList.length - 1];
      const stepIndices = lastEntry.stepIndices || [];
      const targetStepIdx = stepIndices.length > 0 ? stepIndices[0] : null;
      if (targetStepIdx !== null) {
        const sigCacheKey = `${convId}:${targetStepIdx}`;
        const cachedSig = sigStepCache.get(sigCacheKey);
        if (cachedSig && cachedSig.sigInfo) {
          latestSigInfo = cachedSig.sigInfo;
          latestStopReason = cachedSig.stopReason || '';
        } else {
          try {
            const stepRes = await callLsRpc('GetCascadeTrajectorySteps', {
              cascadeId: convId,
              stepOffset: Math.max(0, targetStepIdx - 12),
            });
            const stepList = Array.isArray(stepRes.steps) ? stepRes.steps : [];
            for (let sIdx = stepList.length - 1; sIdx >= 0; sIdx--) {
              const st = stepList[sIdx];
              if (!latestStopReason && st?.plannerResponse?.stopReason) {
                latestStopReason = String(st.plannerResponse.stopReason).replace('STOP_REASON_', '');
              }
              if (!latestSigInfo) {
                const sigB64 =
                  st?.plannerResponse?.thinkingSignature ||
                  st?.metadata?.toolCall?.thinkingSignature ||
                  '';
                if (sigB64) {
                  latestSigInfo = decodeThinkingSignatureFingerprint(sigB64);
                }
              }
              if (latestSigInfo && latestStopReason) break;
            }
            if (!latestSigInfo && sigStepCache.has(`${convId}:lastKnown`)) {
              latestSigInfo = sigStepCache.get(`${convId}:lastKnown`).sigInfo;
            }
            if (latestSigInfo) {
              const sigRecord = {
                sigInfo: latestSigInfo,
                stopReason: latestStopReason,
              };
              sigStepCache.set(sigCacheKey, sigRecord);
              sigStepCache.set(`${convId}:lastKnown`, sigRecord);
            }
          } catch {
            // ignore if step fetch fails
          }
        }
      }
    }

    steps = rawList.map((entry, idx) => {
      const cm = entry.chatModel || {};
      const usage = cm.usage || {};
      const requestedEnum = cm.model || selectedModelEnum || 'UNKNOWN';
      const billedEnum = usage.model || cm.model || selectedModelEnum || 'UNKNOWN';
      const reqCatalog = modelCatalog.get(requestedEnum);
      const billedCatalog = modelCatalog.get(billedEnum);

      const responseModel = cm.responseModel || '';
      const exactModelId =
        cm.modelName ||
        billedCatalog?.modelId ||
        reqCatalog?.modelId ||
        responseModel ||
        billedEnum;
      const requestedModelId = reqCatalog?.modelId || requestedEnum;
      const modelLabel =
        cm.modelDisplayName || billedCatalog?.label || reqCatalog?.label || responseModel || billedEnum;
      const modelTier = billedCatalog?.tier || reqCatalog?.tier || '';
      const modelDescription = billedCatalog?.tagDescription || reqCatalog?.tagDescription || '';
      const execEnum = entry.plannerConfig?.planExecuteConfig?.executionModel || entry.planExecuteConfig?.executionModel || '';
      const execCatalog = execEnum ? modelCatalog.get(execEnum) : null;
      const execModelId = execCatalog?.modelId || execEnum || '';
      const execModelLabel = execCatalog?.label || execModelId;
      const isRouteMismatch = Boolean(
        (cm.model && usage.model && cm.model !== usage.model) ||
          isResponseModelMismatched(requestedModelId, responseModel)
      );

      const apiProvider = (usage.apiProvider || '').replace('API_PROVIDER_', '') || 'UNKNOWN';
      const sessionID = usage.responseHeader?.sessionID || '';
      const responseId = usage.responseId || '';
      const messageId = usage.messageId || '';

      const retryInfos = Array.isArray(cm.retryInfos) ? cm.retryInfos : [];
      let rateLimitRetries = 0;
      let netRetries = 0;
      for (const r of retryInfos) {
        const kind = classifyRetryEntry(r);
        if (kind === 'RATE_LIMIT') rateLimitRetries++;
        else if (kind === 'NET_EOF') netRetries++;
      }
      const retries = rateLimitRetries + netRetries;
      const failedRetry = retryInfos.find((r) => {
        const k = classifyRetryEntry(r);
        return k === 'RATE_LIMIT' || k === 'NET_EOF';
      });
      const retryReason = (failedRetry?.retryReason || '').replace('RETRY_REASON_', '');
      const retryWaitSec = parseDurationSec(failedRetry?.waitTime || '');
      const retryError = failedRetry?.error || '';
      const traceId = retryInfos[retryInfos.length - 1]?.traceId || '';

      const inputTokens = parseInt(usage.inputTokens || '0', 10);
      const outputTokens = parseInt(usage.outputTokens || '0', 10);
      const thinkingTokens = parseInt(usage.thinkingOutputTokens || '0', 10);
      const responseTokens = parseInt(usage.responseOutputTokens || '0', 10);
      const cacheReadTokens = parseInt(usage.cacheReadTokens || '0', 10);
      const thinkingRatioPct =
        outputTokens > 0 ? +((thinkingTokens / outputTokens) * 100).toFixed(1) : 0;

      const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata || {};
      const contextUsed = ctxMeta.estimatedTokensUsed || inputTokens + cacheReadTokens;
      const maxContext = ctxMeta.maxContextTokens || 256000;
      const totalPromptTokens = inputTokens + cacheReadTokens;
      const cacheHitRate =
        totalPromptTokens > 0 ? +((cacheReadTokens / totalPromptTokens) * 100).toFixed(1) : 0;

      const ttftSec = parseDurationSec(cm.timeToFirstToken);
      const streamSec = parseDurationSec(cm.streamingDuration);
      const totalSec = ttftSec + streamSec;

      // Subtract estimated prefill + unstreamed thinking time from TTFT before flagging high wait.
      const expectedPrefillCeilingSec =
        4.0 + inputTokens / 6000 + cacheReadTokens / 25000 + thinkingTokens / 45;
      const pureQueueSec = +Math.max(0, ttftSec - expectedPrefillCeilingSec).toFixed(2);

      const effectiveTps = totalSec > 0.05 ? +(outputTokens / totalSec).toFixed(1) : 0;
      const isBufferedFlush =
        outputTokens > 0 &&
        (streamSec < 1.0 || (streamSec < 2.5 && outputTokens / Math.max(streamSec, 0.05) > 320));
      const activeGenSec = !isBufferedFlush ? streamSec : 0;
      const streamingTps =
        !isBufferedFlush && outputTokens > 0 && streamSec > 0
          ? +(outputTokens / streamSec).toFixed(1)
          : 0;

      const resolvedQuota = resolveQuotaForModel(
        `${modelLabel} ${exactModelId} ${responseModel}`,
        billedCatalog || reqCatalog,
        quotaGroups
      );

      return {
        turnNumber: idx + 1,
        stepIndices: entry.stepIndices || [],
        requestedEnum,
        modelEnum: billedEnum,
        requestedModelId,
        exactModelId,
        modelLabel,
        modelTier,
        modelDescription,
        execModelId,
        execModelLabel,
        responseModel: responseModel || exactModelId || 'N/A',
        isRouteMismatch,
        apiProvider,
        sessionID,
        responseId,
        messageId,
        traceId,
        retries,
        rateLimitRetries,
        netRetries,
        retryReason,
        retryWaitSec,
        retryError,
        quotaRemainingFraction:
          resolvedQuota.fiveHour?.remainingFraction ??
          billedCatalog?.remainingFraction ??
          null,
        quotaResetTime: resolvedQuota.fiveHour?.resetTime ?? billedCatalog?.resetTime ?? null,
        quotaWeeklyRemainingFraction: resolvedQuota.weekly?.remainingFraction ?? null,
        quotaWeeklyResetTime: resolvedQuota.weekly?.resetTime ?? null,
        inputTokens,
        outputTokens,
        thinkingTokens,
        responseTokens,
        thinkingRatioPct,
        cacheReadTokens,
        ttftSec: +ttftSec.toFixed(2),
        pureQueueSec,
        streamSec: +streamSec.toFixed(2),
        activeGenSec: +activeGenSec.toFixed(2),
        totalSec: +totalSec.toFixed(2),
        isBufferedFlush,
        streamingTps,
        effectiveTps,
        contextUsed,
        maxContext,
        cacheHitRate,
      };
    });
  } catch {
    // ignore if trajectory has no generator metadata
  }

  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalSubstantiveTokens = 0;
  let totalSubstantiveGenSec = 0;
  let totalE2ESec = 0;
  let peakStreamingTps = 0;
  let peakEffectiveTps = 0;
  let totalRetries = 0;
  let totalRateLimitRetries = 0;
  let totalNetRetries = 0;
  let routeMismatchCount = 0;
  let lastSubstantiveStep = null;
  let knownExecModelId = '';
  let knownExecModelLabel = '';
  const sessionIds = new Set();

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.execModelId) {
      knownExecModelId = s.execModelId;
      knownExecModelLabel = s.execModelLabel || s.execModelId;
    } else if (knownExecModelId) {
      s.execModelId = knownExecModelId;
      s.execModelLabel = knownExecModelLabel;
    }
    totalOutputTokens += s.outputTokens;
    totalThinkingTokens += s.thinkingTokens;
    totalE2ESec += s.totalSec;
    totalRetries += s.retries || 0;
    totalRateLimitRetries += s.rateLimitRetries || 0;
    totalNetRetries += s.netRetries || 0;
    if (s.isRouteMismatch) routeMismatchCount++;
    if (s.sessionID) sessionIds.add(s.sessionID);

    // Check cache shock compared to previous step
    const prev = i > 0 ? steps[i - 1] : null;
    const isAnthropicStep =
      String(s.apiProvider || '').includes('ANTHROPIC') ||
      String(s.exactModelId || '').includes('claude');
    s.isCacheShock = Boolean(
      prev && s.contextUsed > 30000 && prev.cacheHitRate >= 70 && s.cacheHitRate < 15
    );
    s.isCotCollapsed = Boolean(
      !isAnthropicStep && s.outputTokens >= 220 && s.thinkingRatioPct < 4
    );
    s.isThrottledStep = Boolean(s.rateLimitRetries > 0);

    if (!s.isBufferedFlush && s.streamingTps > 0) {
      totalSubstantiveTokens += s.outputTokens;
      totalSubstantiveGenSec += s.activeGenSec;
      lastSubstantiveStep = s;
      if (s.streamingTps > peakStreamingTps) peakStreamingTps = s.streamingTps;
    }
    if (s.effectiveTps > peakEffectiveTps) peakEffectiveTps = s.effectiveTps;
  }

  const avgEffectiveTps = totalE2ESec > 0.05 ? +(totalOutputTokens / totalE2ESec).toFixed(1) : 0;
  const avgStreamingTps =
    totalSubstantiveGenSec > 0.5
      ? +(totalSubstantiveTokens / totalSubstantiveGenSec).toFixed(1)
      : 0;
  const avgThinkingRatioPct =
    totalOutputTokens > 0 ? +((totalThinkingTokens / totalOutputTokens) * 100).toFixed(1) : 0;

  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
  if (latestStep) {
    latestStep.sigKeyHex = latestSigInfo?.keyHex || '';
    latestStep.sigBytes = latestSigInfo?.byteLen || 0;
    latestStep.stopReason = latestStopReason || 'STOP_PATTERN';
    if (latestStep.isCotCollapsed && avgThinkingRatioPct >= 15 && steps.length > 2) {
      // Do not false-alarm on a post-tool final summary turn when session CoT average is healthy
      latestStep.isCotCollapsed = false;
    }
  }

  const headlineStreamingTps = lastSubstantiveStep?.streamingTps || avgStreamingTps || 0;

  // Build health diagnostics for latest step + conversation
  const healthBadges = [];
  let healthLevel = 'OK'; // OK | WARN | ALERT
  if (latestStep) {
    if (latestStep.isRouteMismatch || routeMismatchCount > 0) {
      healthLevel = 'ALERT';
      healthBadges.push({
        type: 'DEGRADE',
        label: '路由不一致',
        detail: `请求 ${latestStep.requestedModelId} 后端返回 ${latestStep.responseModel || latestStep.exactModelId}`,
      });
    }
    if (latestStep.rateLimitRetries > 0) {
      if (healthLevel !== 'ALERT') healthLevel = 'WARN';
      healthBadges.push({
        type: 'THROTTLE',
        label: `本轮限流重试 ${latestStep.rateLimitRetries}x`,
        detail: `触发上游 429/过载重试 (${latestStep.retryError || latestStep.retryReason}, 等待 ${latestStep.retryWaitSec}s)`,
      });
    } else if (totalRateLimitRetries > 0) {
      healthBadges.push({
        type: 'THROTTLE_HIST',
        label: `历史限流 ${totalRateLimitRetries}x`,
        detail: `该会话历史发生过 ${totalRateLimitRetries} 次上游 429/过载重试`,
      });
    }
    if (latestStep.netRetries > 0) {
      healthBadges.push({
        type: 'NET_RETRY',
        label: `本轮网络重连 ${latestStep.netRetries}x`,
        detail: `本地代理/网络闪断重连: ${latestStep.retryError}`,
      });
    } else if (totalNetRetries > 0) {
      healthBadges.push({
        type: 'NET_HIST',
        label: `历史网络重连 ${totalNetRetries}x`,
        detail: `该会话历史发生过 ${totalNetRetries} 次代理/网络 EOF 重连 (非官方限流)`,
      });
    }
    if (latestStep.pureQueueSec >= 15 && latestStep.ttftSec >= 20) {
      healthBadges.push({
        type: 'QUEUE',
        label: `首字高延迟 ${latestStep.ttftSec}s`,
        detail: `扣除预填充与思考估计后净延迟约 ${latestStep.pureQueueSec}s (总 TTFT ${latestStep.ttftSec}s，未必是限流)`,
      });
    }
    if (!latestStep.isBufferedFlush && latestStep.streamingTps > 0 && latestStep.streamingTps < 20) {
      healthBadges.push({
        type: 'SLOW_TPS',
        label: `吐字偏慢 ${latestStep.streamingTps}`,
        detail: `真实流式吐字 ${latestStep.streamingTps} tok/s (均速 ${avgStreamingTps})`,
      });
    }
    if (latestStep.isCotCollapsed) {
      if (healthLevel !== 'ALERT') healthLevel = 'WARN';
      healthBadges.push({
        type: 'COT_LOW',
        label: `思考偏低 ${latestStep.thinkingRatioPct}%`,
        detail: `本轮输出 ${latestStep.outputTokens} tok 中思考链仅占 ${latestStep.thinkingRatioPct}%`,
      });
    }
    if (latestStep.isCacheShock) {
      if (healthLevel !== 'ALERT') healthLevel = 'WARN';
      healthBadges.push({
        type: 'CACHE_SHOCK',
        label: '缓存击穿',
        detail: `长上下文 (${Math.round(latestStep.contextUsed / 1000)}k) 缓存命中骤降至 ${latestStep.cacheHitRate}%`,
      });
    }
  }

  const entry = {
    stepCount: stepHint,
    mtimeMs,
    fetchedAt: Date.now(),
    steps,
    summary: {
      totalInvocations: steps.length,
      totalOutputTokens,
      totalThinkingTokens,
      avgThinkingRatioPct,
      totalRetries,
      totalRateLimitRetries,
      totalNetRetries,
      routeMismatchCount,
      sessionDriftCount: Math.max(0, sessionIds.size - 1),
      headlineStreamingTps,
      avgStreamingTps,
      avgEffectiveTps,
      peakStreamingTps,
      peakEffectiveTps,
      sigKeyHex: latestSigInfo?.keyHex || '',
      sigBytes: latestSigInfo?.byteLen || 0,
      stopReason: latestStopReason || '',
      healthLevel,
      healthBadges,
    },
  };
  trajectoryMetaCache.set(convId, entry);
  return entry;
}
