import { callLsRpc, readTaskLogPreview } from './contract.mjs';

const bgStepResolvedCache = new Map();

export function isBgStepUnresolved(convId, stepIndex) {
  const cached = bgStepResolvedCache.get(`${convId}:${stepIndex}`);
  return !cached || cached.isRunning;
}

/**
 * Resolves live status of background tasks via Language Server GetCascadeTrajectorySteps.
 */
export async function resolveBackgroundTasks(convId, bgCandidates, nowMs) {
  if (!Array.isArray(bgCandidates) || bgCandidates.length === 0) {
    return [];
  }

  // Keep all unfinished candidates (up to last 6) + up to 1 most recent finished candidate
  const unfinished = bgCandidates.filter((c) => !c.transcriptFinished).slice(-6);
  const finishedRecent = bgCandidates.filter((c) => c.transcriptFinished).slice(-1);
  const toCheck = [...unfinished, ...finishedRecent];

  const resolved = await Promise.all(
    toCheck.map(async (cand) => {
      const cacheKey = `${convId}:${cand.stepIndex}`;
      const cachedDone = bgStepResolvedCache.get(cacheKey);
      if (cachedDone && (cand.transcriptFinished || !cachedDone.isRunning)) {
        return cachedDone;
      }

      let status = cand.transcriptFinished ? cand.transcriptStatus : 'DONE';
      let startedAt = cand.startedAt;
      let completedAt = cand.completedAt;
      let toolSummary = cand.toolSummary;
      let commandLine = cand.commandLine;
      let isDaemon = cand.isDaemon;

      // Only query LS step status if the task is not yet finished in transcript, or we lack its commandLine
      if (!cand.transcriptFinished || !commandLine) {
        try {
          const stepRes = await callLsRpc('GetCascadeTrajectorySteps', {
            cascadeId: convId,
            stepOffset: cand.stepIndex,
          });
          const stepObj = Array.isArray(stepRes.steps) ? stepRes.steps[0] : null;
          if (stepObj) {
            const rawStatus = String(stepObj.status || '').replace('CORTEX_STEP_STATUS_', '');
            if (rawStatus) {
              status = rawStatus;
            }
            if (cand.transcriptFinished && (status === 'RUNNING' || status === 'PENDING')) {
              status = cand.transcriptStatus || 'DONE';
            }

            const td = stepObj.taskDetails || {};
            if (td.title) toolSummary = td.title;
            if (td.description) commandLine = td.description;
            if (td.movedToBackgroundAt && !startedAt) startedAt = td.movedToBackgroundAt;
            if (typeof td.isDaemon === 'boolean') isDaemon = td.isDaemon;

            const rc = stepObj.runCommand || {};
            if (rc.commandLine) commandLine = rc.commandLine;

            const meta = stepObj.metadata || {};
            if (meta.startedAt || meta.createdAt) {
              startedAt = meta.startedAt || meta.createdAt;
            }
            if (meta.completedAt) {
              completedAt = meta.completedAt;
            }
            if (meta.toolCall?.argumentsJson) {
              try {
                const parsedArgs = JSON.parse(meta.toolCall.argumentsJson);
                if (parsedArgs.toolSummary) toolSummary = parsedArgs.toolSummary;
                if (parsedArgs.CommandLine) commandLine = parsedArgs.CommandLine;
                if (typeof parsedArgs.IsDaemon === 'boolean') isDaemon = parsedArgs.IsDaemon;
              } catch {
                // ignore JSON parse error
              }
            }
          } else if (!cand.transcriptFinished) {
            status = cand.logMtimeMs && nowMs - cand.logMtimeMs < 30000 ? 'RUNNING' : 'DONE';
          }
        } catch {
          if (!cand.transcriptFinished) {
            status = cand.logMtimeMs && nowMs - cand.logMtimeMs < 30000 ? 'RUNNING' : 'DONE';
          }
        }
      }

      const isRunning = status === 'RUNNING' || status === 'PENDING';
      const startMs = startedAt ? new Date(startedAt).getTime() : nowMs;
      const endMs = !isRunning && completedAt ? new Date(completedAt).getTime() : nowMs;
      const elapsedSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
      const logPreview = readTaskLogPreview(convId, cand.stepIndex, 2);

      const item = {
        stepIndex: cand.stepIndex,
        taskId: cand.taskId,
        toolName: cand.toolName,
        toolSummary: toolSummary || commandLine || `Task #${cand.stepIndex}`,
        commandLine: commandLine || toolSummary || '',
        isDaemon,
        status,
        isRunning,
        startedAt,
        startedAtMs: startMs,
        completedAt,
        elapsedSec,
        logSizeBytes: logPreview.sizeBytes,
        lastLogLine:
          logPreview.tailLines.length > 0
            ? logPreview.tailLines[logPreview.tailLines.length - 1]
            : '',
      };
      if (!isRunning) {
        bgStepResolvedCache.set(cacheKey, item);
      }
      return item;
    })
  );

  // Sort: RUNNING first, then by stepIndex descending
  resolved.sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    return b.stepIndex - a.stepIndex;
  });

  // Return all running tasks + at most 1 recently finished task so tail stays compact
  const runningList = resolved.filter((t) => t.isRunning);
  const recentDone = resolved.filter((t) => !t.isRunning).slice(0, 1);
  return [...runningList, ...recentDone];
}
