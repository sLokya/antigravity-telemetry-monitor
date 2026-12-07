import { callLsRpc, readTaskLogPreview } from './contract.mjs';
import { navigateCodexDesktopThread, stopCodexTurn } from './codex_fleet.mjs';
import { acknowledgeFingerprintChanges } from '../fingerprint_ledger.mjs';
import { dismissConversation, restoreConversation } from '../fleet/index.mjs';
import { handleQuotaAction } from '../quota/index.mjs';
import { handleUpdaterAction } from '../updater/index.mjs';

export async function handleActionRequest(data) {
  const action = data?.action;
  const quotaRes = handleQuotaAction(data, Date.now());
  if (quotaRes) return quotaRes;
  const updaterRes = await handleUpdaterAction(data);
  if (updaterRes) return updaterRes;

  if (action === 'ack_fingerprint') {
    acknowledgeFingerprintChanges(data?.modelFamily || '');
    return {
      ok: true,
      message: data?.modelFamily
        ? `已将 ${data.modelFamily} 当前指纹更新为本地基线`
        : '已确认全部指纹变更并更新本地基线',
    };
  }

  if (action === 'open_codex_thread') {
    const rawThreadId = String(data?.threadId || data?.conversationId || '').replace(/^codex:/, '');
    if (!rawThreadId) {
      return { ok: false, error: 'Missing threadId for open_codex_thread' };
    }
    try {
      await navigateCodexDesktopThread(rawThreadId);
      return {
        ok: true,
        message: `已在 Codex Desktop 跳转至会话 ${rawThreadId.slice(0, 8)}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: String(err?.message || err),
      };
    }
  }

  if (action === 'stop_codex_turn') {
    const rawThreadId = String(data?.threadId || data?.conversationId || '').replace(/^codex:/, '');
    return stopCodexTurn(rawThreadId);
  }

  const convId = data?.conversationId;
  const stepIndex = Number(data?.stepIndex);
  const stepIndices = Array.isArray(data?.stepIndices)
    ? data.stepIndices.map(Number).filter((n) => !Number.isNaN(n))
    : !Number.isNaN(stepIndex)
      ? [stepIndex]
      : [];

  if (!action || !convId) {
    return { ok: false, error: 'Missing action or conversationId' };
  }

  try {
    if (action === 'dismiss_task') {
      dismissConversation(convId, Date.now());
      return { ok: true, message: '已从最近活跃中关闭该卡片' };
    }

    if (action === 'restore_task') {
      restoreConversation(convId);
      return { ok: true, message: '已恢复卡片到最近活跃列表' };
    }

    if (action === 'kill_bg_task') {
      if (stepIndices.length === 0) {
        return { ok: false, error: 'Missing stepIndex for kill_bg_task' };
      }
      await callLsRpc('CancelCascadeSteps', {
        cascadeId: convId,
        stepIndices,
      });
      const label = stepIndices.map((idx) => `task-${idx}`).join(', ');
      return { ok: true, message: `已停止后台任务 ${label}` };
    }

    if (action === 'cancel_turn') {
      await callLsRpc('CancelCascadeInvocation', {
        cascadeId: convId,
        killBackgroundTasks: Boolean(data?.killBackgroundTasks),
      });
      return {
        ok: true,
        message: data?.killBackgroundTasks ? '已停止回合并清理后台任务' : '已停止当前回合',
      };
    }

    if (action === 'force_stop_tree') {
      await callLsRpc('CancelCascadeInvocation', {
        cascadeId: convId,
        killBackgroundTasks: true,
      }).catch(() => {});
      await callLsRpc('ForceStopCascadeTree', {
        conversationId: convId,
      });
      return { ok: true, message: '已强制停止该会话及全部子代理/后台进程' };
    }

    if (action === 'send_to_bg') {
      await callLsRpc('SendStepsToBackground', {
        conversationId: convId,
        stepIndices: [stepIndex],
      });
      return { ok: true, message: `已将步骤 #${stepIndex} 转为后台运行` };
    }

    if (action === 'tail_bg_log') {
      const preview = readTaskLogPreview(convId, stepIndex, 35);
      return {
        ok: true,
        exists: preview.exists,
        sizeBytes: preview.sizeBytes,
        log: preview.tailLines.join('\n') || '(日志文件暂无输出)',
      };
    }

    return { ok: false, error: `Unknown action: ${action}` };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
