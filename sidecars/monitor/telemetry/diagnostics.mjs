export function buildDiagSummaryTag(latestStep, summary, fpInfo) {
  const sigHex = summary?.sigKeyHex || '';
  const totalRateLimitRetries = summary?.totalRateLimitRetries || 0;
  const totalNetRetries = summary?.totalNetRetries || 0;
  const routeMismatch = Boolean(latestStep?.isRouteMismatch || (summary?.routeMismatchCount || 0) > 0);
  const fpChanged = fpInfo?.status === 'CHANGED';

  // Only actual 429 / capacity / quota retries count as rate-limiting.
  const isRateRetryNow = (latestStep?.rateLimitRetries || 0) > 0;
  const isNetRetryNow = (latestStep?.netRetries || 0) > 0;
  const isQueueNow = Boolean(latestStep && latestStep.pureQueueSec >= 15 && latestStep.ttftSec >= 20);
  const isSlowNow = Boolean(
    latestStep && !latestStep.isBufferedFlush && latestStep.streamingTps > 0 && latestStep.streamingTps < 20
  );

  const isCotLowNow = Boolean(latestStep?.isCotCollapsed);
  const isCacheShockNow = Boolean(latestStep?.isCacheShock);
  const isDegradeNow = routeMismatch || isCotLowNow || isCacheShockNow;

  const details = [];
  if (fpChanged) {
    details.push(`签名头变更: 基线 0x${fpInfo.baselineKeyHex} → 当前 0x${sigHex} (仅反映签名格式/密钥版本变化)`);
  } else if (sigHex) {
    details.push(`签名头: 0x${sigHex} (同系模型共用协议头，不区分具体型号)`);
  }
  if (routeMismatch) {
    details.push(`路由异常: 请求 ${latestStep?.requestedModelId} → 实跑 ${latestStep?.responseModel || latestStep?.exactModelId}`);
  }
  if (isRateRetryNow) {
    details.push(`本轮触发 429/限流重试 ${latestStep.rateLimitRetries}x (${latestStep.retryError || latestStep.retryReason})`);
  } else if (totalRateLimitRetries > 0) {
    details.push(`历史触发 429/限流重试 ${totalRateLimitRetries}x`);
  }
  if (isNetRetryNow) {
    details.push(`本轮网络/代理闪断重连 ${latestStep.netRetries}x (${latestStep.retryError})`);
  } else if (totalNetRetries > 0) {
    details.push(`历史网络/代理 EOF 重连 ${totalNetRetries}x (非官方限流)`);
  }
  if (isQueueNow) {
    details.push(`扣除预填充与思考估计后净延迟 ${latestStep.pureQueueSec}s (总 TTFT ${latestStep.ttftSec}s，未必是429限流)`);
  }
  if (isSlowNow) {
    details.push(`真实流式吐字偏慢 ${latestStep.streamingTps} tok/s`);
  }
  if (isCotLowNow) {
    details.push(`长输出思考链占比偏低 ${latestStep.thinkingRatioPct}% (均 ${summary?.avgThinkingRatioPct ?? 0}%)`);
  } else if (latestStep) {
    details.push(`思考链 ${latestStep.thinkingRatioPct}% (均 ${summary?.avgThinkingRatioPct ?? 0}%)`);
  }
  if (isCacheShockNow) {
    details.push(`长上下文缓存骤降至 ${latestStep.cacheHitRate}%`);
  }

  const tooltip = details.join(' · ') || '无异常重试';

  if (routeMismatch) {
    return {
      level: 'ALERT',
      code: 'ROUTE_DEGRADE',
      label: '🚨 路由不一致',
      detail: tooltip,
    };
  }
  if (fpChanged) {
    return {
      level: 'WARN',
      code: 'FP_CHANGED',
      label: '🔑 签名头变更',
      detail: tooltip,
    };
  }
  if (isRateRetryNow && isDegradeNow) {
    return {
      level: 'ALERT',
      code: 'BOTH_WARN',
      label: '🚨 限流重试+异常',
      detail: tooltip,
    };
  }
  if (isRateRetryNow) {
    return {
      level: 'WARN',
      code: 'THROTTLE_NOW',
      label: `⚠️ 限流重试${latestStep.rateLimitRetries}x`,
      detail: tooltip,
    };
  }
  if (isDegradeNow) {
    const sub = isCotLowNow ? `少思${latestStep.thinkingRatioPct}%` : '缓存击穿';
    return {
      level: 'WARN',
      code: 'DEGRADE_NOW',
      label: `⚠️ ${sub}`,
      detail: tooltip,
    };
  }
  if (isNetRetryNow) {
    return {
      level: 'INFO',
      code: 'NET_RETRY_NOW',
      label: `🌐 网络重连(${latestStep.netRetries}x)`,
      detail: tooltip,
    };
  }
  if (isQueueNow) {
    return {
      level: 'INFO',
      code: 'HIGH_TTFT',
      label: `⏳ 首字高延迟 ${Math.round(latestStep.ttftSec)}s`,
      detail: tooltip,
    };
  }
  if (isSlowNow) {
    return {
      level: 'INFO',
      code: 'SLOW_TPS',
      label: `🐢 偏慢 ${Math.round(latestStep.streamingTps)}`,
      detail: tooltip,
    };
  }
  if (totalRateLimitRetries > 0) {
    return {
      level: 'INFO',
      code: 'THROTTLE_HIST',
      label: `⚡ 曾限流(${totalRateLimitRetries}x)`,
      detail: tooltip,
    };
  }
  return {
    level: 'OK',
    code: 'HEALTHY',
    label: '✓ 正常',
    detail: tooltip,
  };
}
