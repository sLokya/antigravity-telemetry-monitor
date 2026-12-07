export function resolveTaskWorkingState(convId, lsStatus, transcriptInfo, hookState, nowMs) {
  const isEngineRunning = lsStatus === 'CASCADE_RUN_STATUS_RUNNING';

  // 1. Check live hook state first (tighten fallback window if LS already reports IDLE)
  const hookMaxAgeMs = isEngineRunning ? 90000 : 12000;
  if (hookState && hookState.conversationId === convId && nowMs - hookState.timestampMs < hookMaxAgeMs) {
    if (hookState.eventType === 'PreInvocation') {
      const elapsed = ((nowMs - hookState.timestampMs) / 1000).toFixed(1);
      return {
        stateCode: 'THINKING',
        stateLabel: '推理思考中',
        stateDetail: `模型正在推理 (${elapsed}s)`,
        isRunning: true,
      };
    }
  }

  // 2. Check LS status + transcript tail
  if (isEngineRunning) {
    if (transcriptInfo) {
      if (transcriptInfo.lastStepType === 'USER_INPUT') {
        return {
          stateCode: 'THINKING',
          stateLabel: '首字思考中',
          stateDetail: '正在处理输入并生成首字响应 (Prefill / Thinking)...',
          isRunning: true,
        };
      }
      if (transcriptInfo.lastStepType === 'PLANNER_RESPONSE' && transcriptInfo.lastToolCalls.length > 0) {
        const tc = transcriptInfo.lastToolCalls[0];
        const detail = tc.summary ? `${tc.name}: ${tc.summary}` : tc.name;
        return {
          stateCode: 'TOOL_RUNNING',
          stateLabel: `执行工具: ${tc.name}`,
          stateDetail: detail,
          isRunning: true,
        };
      }
      return {
        stateCode: 'RUNNING',
        stateLabel: '运行中',
        stateDetail: `正在执行步骤 (#${transcriptInfo.totalSteps})`,
        isRunning: true,
      };
    }
    return {
      stateCode: 'RUNNING',
      stateLabel: '运行中',
      stateDetail: 'Agent 正在活跃运行',
      isRunning: true,
    };
  }

  // 3. Fallback if transcript was modified very recently (<12s)
  if (transcriptInfo && nowMs - transcriptInfo.mtimeMs < 12000) {
    if (transcriptInfo.lastStepType === 'PLANNER_RESPONSE' && transcriptInfo.lastToolCalls.length > 0) {
      const tc = transcriptInfo.lastToolCalls[0];
      return {
        stateCode: 'TOOL_RUNNING',
        stateLabel: `执行工具: ${tc.name}`,
        stateDetail: tc.summary || tc.name,
        isRunning: true,
      };
    }
  }

  return {
    stateCode: 'IDLE',
    stateLabel: '空闲就绪',
    stateDetail: '等待指令 / 回合完成',
    isRunning: false,
  };
}

export function promoteBgWorkingState(workState, backgroundTasks) {
  const runningBgList = (backgroundTasks || []).filter((b) => b.isRunning);
  const activeNonDaemonBgList = runningBgList.filter((b) => !b.isDaemon);
  const runningDaemonList = runningBgList.filter((b) => b.isDaemon);
  const runningBgCount = activeNonDaemonBgList.length;
  const runningDaemonCount = runningDaemonList.length;

  let stateCode = workState.stateCode;
  let stateLabel = workState.stateLabel;
  let stateDetail = workState.stateDetail;
  if (!workState.isRunning && runningBgCount > 0) {
    stateCode = 'BG_RUNNING';
    stateLabel = runningBgCount > 1 ? `后台运行 (${runningBgCount})` : '后台任务中';
    const firstBg = activeNonDaemonBgList[0];
    stateDetail = `回合已完成 · 后台正在执行 ${firstBg.taskId}: ${firstBg.toolSummary || firstBg.commandLine}`;
  } else if (!workState.isRunning && runningDaemonCount > 0) {
    const firstDaemon = runningDaemonList[0];
    stateLabel = '已就绪 · 常驻服务';
    stateDetail = `回合已完成 · 常驻服务运行中 (${firstDaemon.toolSummary || firstDaemon.commandLine})`;
  }
  return { stateCode, stateLabel, stateDetail, runningBgCount, runningDaemonCount };
}
