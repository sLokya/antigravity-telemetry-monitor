import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BRAIN_DIR, stripWrappingQuotes } from './contract.mjs';
import { extractUserPromptPreview, buildWakeTurn } from '../turn_aggregator.mjs';

const transcriptInspectCache = new Map();

/**
 * Inspects transcript.jsonl and .system_generated/tasks for both the latest turn state AND background tasks.
 */
export function inspectTranscriptAndBgCandidates(convId) {
  try {
    const transcriptPath = join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) return null;
    const st = statSync(transcriptPath);
    const tasksDir = join(BRAIN_DIR, convId, '.system_generated', 'tasks');
    const tasksDirMtime = existsSync(tasksDir) ? statSync(tasksDir).mtimeMs : 0;

    const cached = transcriptInspectCache.get(convId);
    if (
      cached &&
      cached.fileMtimeMs === st.mtimeMs &&
      cached.fileSize === st.size &&
      cached.tasksDirMtime === tasksDirMtime &&
      Date.now() - cached.cachedAtMs < 8000
    ) {
      return cached.result;
    }

    const raw = readFileSync(transcriptPath, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    if (lines.length === 0) return null;

    let lastPlannerStep = null;
    let lastStep = null;
    const bgMap = new Map(); // stepIndex -> candidate info
    const codexThreadIdSet = new Set();
    const userTurns = [];
    const wakeTurns = [];
    let firstCreatedAtMs = 0;
    let prevLineCreatedMs = 0;
    let prevLineWasSys = false;
    let prevPlannerObj = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isTail = i >= lines.length - 12;
      const isUserInput = line.includes('"USER_INPUT"');
      const isSysMsg = line.includes('"SYSTEM_MESSAGE"');
      const createdMatch = line.match(/"created_at"\s*:\s*"([^"]+)"/);
      const lineCreatedMs = createdMatch ? Date.parse(createdMatch[1]) || 0 : 0;
      if (i === 0 && lineCreatedMs) firstCreatedAtMs = lineCreatedMs;
      const curPrevCreatedMs = prevLineCreatedMs;
      const curPrevWasSys = prevLineWasSys;
      if (lineCreatedMs) prevLineCreatedMs = lineCreatedMs;
      prevLineWasSys = isSysMsg;

      const hasBgSpawn = line.includes('Tool is running as a background task with task id:');
      const hasBgFinish =
        (line.includes('Task id "') &&
          (line.includes('" finished') || line.includes('was stopped'))) ||
        (line.includes('/task-') &&
          (line.includes('cancelled') ||
            line.includes('killed') ||
            line.includes('Status: DONE') ||
            line.includes('Status: CANCELED') ||
            line.includes('Status: ERROR')));
      const mightBePlannerBeforeBg =
        (i + 1 < lines.length &&
          lines[i + 1].includes('Tool is running as a background task with task id:')) ||
        (i + 2 < lines.length &&
          lines[i + 2].includes('Tool is running as a background task with task id:'));
      const hasCodexRef =
        line.includes('--thread-id') || line.includes('threadId') || line.includes('codex_chat');

      if (hasCodexRef) {
        const tidRegex =
          /(?:--thread-id\s+["'\\]*|"threadId"\s*:\s*\\?")([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
        let tm;
        while ((tm = tidRegex.exec(line)) !== null) {
          const tid = tm[1].toLowerCase();
          codexThreadIdSet.delete(tid);
          codexThreadIdSet.add(tid);
        }
      }

      if (!isTail && !isUserInput && !isSysMsg && !hasBgSpawn && !hasBgFinish && !mightBePlannerBeforeBg) {
        continue;
      }

      try {
        const obj = JSON.parse(line);
        if (obj.type === 'USER_INPUT') {
          userTurns.push({
            stepIndex: obj.step_index ?? i,
            createdAtMs: obj.created_at ? Date.parse(obj.created_at) || 0 : 0,
            promptPreview: extractUserPromptPreview(obj.content || ''),
          });
        } else {
          const wake = buildWakeTurn(obj, i, curPrevCreatedMs, curPrevWasSys, wakeTurns.length);
          if (wake) wakeTurns.push(wake);
        }
        if (obj.type === 'PLANNER_RESPONSE') {
          prevPlannerObj = obj;
          if (isTail) lastPlannerStep = obj;
        }
        if (isTail) {
          lastStep = obj;
        }

        if (hasBgSpawn && (obj.type === 'GENERIC' || obj.type === 'TOOL_RESPONSE')) {
          const contentStr = String(obj.content || '');
          const idMatch = contentStr.match(
            /Tool is running as a background task with task id:\s*(?:([0-9a-fA-F-]+)\/)?task-(\d+)/
          );
          if (!idMatch) continue;
          const matchedConvId = idMatch[1] || convId;
          if (matchedConvId !== convId) continue;
          const resolvedStepIdx = Number(idMatch[2]);

          const descMatch = contentStr.match(/Task Description:\s*([^\r\n]+)/);
          const descFromContent = descMatch ? descMatch[1].trim() : '';

          // Match with tool call from preceding planner step
          let toolName = 'run_command';
          let toolSummary = '';
          let commandLine = descFromContent;
          let isDaemon = false;

          if (prevPlannerObj && Array.isArray(prevPlannerObj.tool_calls)) {
            const cmdCalls = prevPlannerObj.tool_calls.filter(
              (c) => c.name === 'run_command' || c.name === 'schedule'
            );
            const tc =
              cmdCalls.find((c) => {
                const cmdArg = stripWrappingQuotes(c.args?.CommandLine || c.args?.Prompt || '');
                return descFromContent && cmdArg === descFromContent;
              }) ||
              cmdCalls[0] ||
              prevPlannerObj.tool_calls[0];
            if (tc) {
              toolName = tc.name || 'run_command';
              const args = tc.args || {};
              toolSummary = stripWrappingQuotes(
                args.toolSummary || args.Prompt || descFromContent || args.CommandLine || ''
              );
              commandLine =
                descFromContent ||
                stripWrappingQuotes(args.CommandLine || args.CronExpression || '');
              isDaemon = args.IsDaemon === true || args.IsDaemon === 'true';
            }
          }

          bgMap.set(resolvedStepIdx, {
            stepIndex: resolvedStepIdx,
            taskId: `task-${resolvedStepIdx}`,
            toolName,
            toolSummary: toolSummary || descFromContent || `Background Task #${resolvedStepIdx}`,
            commandLine: commandLine || toolSummary,
            isDaemon,
            startedAt: obj.created_at || '',
            completedAt: '',
            transcriptFinished: false,
            transcriptStatus: obj.status || 'RUNNING',
            logMtimeMs: 0,
          });
        }

        if (hasBgFinish) {
          const contentStr = String(obj.content || '');
          const finishRegex = new RegExp(`${convId}\\/task-(\\d+)`, 'g');
          let fm;
          while ((fm = finishRegex.exec(contentStr)) !== null) {
            const idx = Number(fm[1]);
            const existing = bgMap.get(idx);
            if (existing) {
              if (
                obj.type === 'SYSTEM_MESSAGE' &&
                (contentStr.includes('" finished') || contentStr.includes('was stopped'))
              ) {
                existing.transcriptFinished = true;
                existing.completedAt = obj.created_at || '';
                existing.transcriptStatus = contentStr.includes('was stopped')
                  ? 'CANCELED'
                  : 'DONE';
              } else if (obj.type === 'GENERIC' || obj.type === 'TOOL_RESPONSE') {
                if (
                  contentStr.includes('cancelled') ||
                  contentStr.includes('killed') ||
                  contentStr.includes('Status: CANCELED')
                ) {
                  existing.transcriptFinished = true;
                  existing.completedAt = obj.created_at || '';
                  existing.transcriptStatus = 'CANCELED';
                } else if (
                  contentStr.includes('Status: DONE') ||
                  contentStr.includes('Status: ERROR')
                ) {
                  existing.transcriptFinished = true;
                  existing.completedAt = obj.created_at || '';
                  existing.transcriptStatus = contentStr.includes('Status: ERROR')
                    ? 'ERROR'
                    : 'DONE';
                }
              }
            }
          }
        }
      } catch {
        // ignore malformed line
      }
    }

    // Also inspect .system_generated/tasks/task-*.log so no background task is missed
    let latestTaskLogMtimeMs = 0;
    try {
      if (existsSync(tasksDir)) {
        const files = readdirSync(tasksDir);
        for (const f of files) {
          const m = f.match(/^task-(\d+)\.log$/);
          if (!m) continue;
          const idx = Number(m[1]);
          const logPath = join(tasksDir, f);
          const lst = statSync(logPath);
          if (lst.mtimeMs > latestTaskLogMtimeMs) latestTaskLogMtimeMs = lst.mtimeMs;
          if (bgMap.has(idx)) {
            bgMap.get(idx).logMtimeMs = lst.mtimeMs;
          } else {
            bgMap.set(idx, {
              stepIndex: idx,
              taskId: `task-${idx}`,
              toolName: 'run_command',
              toolSummary: `Background Task #${idx}`,
              commandLine: '',
              isDaemon: false,
              startedAt: new Date(lst.birthtimeMs || lst.mtimeMs).toISOString(),
              completedAt: '',
              transcriptFinished: Date.now() - lst.mtimeMs > 25 * 1000,
              transcriptStatus: 'DONE',
              logMtimeMs: lst.mtimeMs,
            });
          }
        }
      }
    } catch {
      // ignore tasks dir scan errors
    }

    const lastToolCalls = (lastPlannerStep?.tool_calls || []).map((tc) => ({
      name: tc.name,
      summary: stripWrappingQuotes(tc.args?.toolSummary || ''),
    }));

    const bgCandidates = Array.from(bgMap.values()).sort((a, b) => a.stepIndex - b.stepIndex);
    const unclosedBgCount = bgCandidates.filter((c) => !c.transcriptFinished).length;
    const unclosedNonDaemonBgCount = bgCandidates.filter(
      (c) => !c.transcriptFinished && !c.isDaemon
    ).length;
    const codexThreadIds = Array.from(codexThreadIdSet).reverse();

    const result = {
      mtimeMs: Math.max(st.mtimeMs, latestTaskLogMtimeMs),
      totalSteps: lines.length,
      lastStepIndex: lastStep?.step_index ?? null,
      lastStepType: lastStep?.type || '',
      lastStepStatus: lastStep?.status || '',
      lastStepCreatedAt: lastStep?.created_at || '',
      lastToolCalls,
      bgCandidates,
      unclosedBgCount,
      unclosedNonDaemonBgCount,
      codexThreadIds,
      userTurns,
      wakeTurns,
      firstCreatedAtMs,
    };

    transcriptInspectCache.set(convId, {
      fileMtimeMs: st.mtimeMs,
      fileSize: st.size,
      tasksDirMtime,
      cachedAtMs: Date.now(),
      result,
    });
    return result;
  } catch {
    return null;
  }
}
