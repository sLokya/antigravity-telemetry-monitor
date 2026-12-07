import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MONITOR_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const HOME = homedir();
export const AGY_DIR = join(HOME, '.gemini', 'antigravity');
export const BRAIN_DIR = join(AGY_DIR, 'brain');
export const ANNOTATIONS_DIR = join(AGY_DIR, 'annotations');
export const SCRATCH_DIR = join(AGY_DIR, 'scratch');
export const LIVE_STATE_FILE = join(SCRATCH_DIR, 'telemetry_live_state.json');

export const CODEX_DIR = join(HOME, '.codex');
export const CODEX_STATE_DB = join(CODEX_DIR, 'state_5.sqlite');
export const CODEX_CATALOG_DB = join(CODEX_DIR, 'sqlite', 'codex.db');
export const CODEX_BRIDGE_ACTIVE_FILE = join(CODEX_DIR, '.agy-bridge-active.json');

export const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
export const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN;

export function hasLsAddress() {
  return Boolean(LS_ADDR);
}

export const UI_SCRIPTS = [
  'ui_i18n.js',
  'ui_card_metrics.js',
  'ui_subagent_tray.js',
  'ui_turn_list.js',
  'ui_inline_detail.js',
  'ui_quota_calibration.js',
  'ui_updater.js',
  'ui_fleet_cards.js',
];

export const FALLBACK_MODEL_CATALOG = {
  MODEL_PLACEHOLDER_M525: { modelId: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', tier: 'High' },
  MODEL_PLACEHOLDER_M526: { modelId: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M527: { modelId: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M528: { modelId: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', tier: 'XHigh' },
  MODEL_PLACEHOLDER_M427: { modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', tier: 'High' },
  MODEL_PLACEHOLDER_M437: { modelId: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M438: { modelId: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M417: { modelId: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)', tier: 'High' },
  MODEL_PLACEHOLDER_M418: { modelId: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M419: { modelId: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M667: { modelId: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', tier: 'Pro' },
  MODEL_PLACEHOLDER_M681: { modelId: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)', tier: 'Pro' },
  MODEL_PLACEHOLDER_M669: { modelId: 'gemini-flash-worker-agy', label: 'Gemini Flash', tier: 'Fast' },
  MODEL_PLACEHOLDER_M318: { modelId: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)', tier: 'High' },
  MODEL_PLACEHOLDER_M319: { modelId: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M320: { modelId: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M400: { modelId: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M401: { modelId: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M402: { modelId: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', tier: 'High' },
  MODEL_PLACEHOLDER_M403: { modelId: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)', tier: 'Low' },
  MODEL_PLACEHOLDER_M404: { modelId: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', tier: 'Med' },
  MODEL_PLACEHOLDER_M405: { modelId: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', tier: 'High' },
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: { modelId: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)', tier: 'Med' },
  MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE: { modelId: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', tier: 'Lite' },
};

export async function callLsRpc(method, payload = {}) {
  const res = await fetch(
    `http://${LS_ADDR}/exa.language_server_pb.LanguageServerService/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': CSRF_TOKEN,
      },
      body: JSON.stringify(payload),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`RPC ${method} failed (${res.status}): ${errText}`);
  }
  return res.json();
}

export function parseDurationSec(durStr) {
  if (!durStr || typeof durStr !== 'string') return 0;
  const s = durStr.trim();
  if (s.endsWith('ms')) {
    return parseFloat(s.slice(0, -2)) / 1000;
  }
  if (s.endsWith('s')) {
    return parseFloat(s.slice(0, -1));
  }
  return parseFloat(s) || 0;
}

export function extractWorkspaceLabel(workspaces) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return 'Global';
  const uri = workspaces[0]?.workspaceFolderAbsoluteUri || '';
  if (!uri) return 'Global';
  const decoded = decodeURIComponent(uri).replace(/\/+$/, '');
  const parts = decoded.split(/[\\/]/);
  return parts[parts.length - 1] || 'Workspace';
}

export function readConversationTitle(convId) {
  try {
    const p = join(ANNOTATIONS_DIR, `${convId}.pbtxt`);
    if (!existsSync(p)) return convId.slice(0, 8);
    const raw = readFileSync(p, 'utf-8');
    const m = raw.match(/title:\s*"([^"]+)"/);
    return m ? m[1] : convId.slice(0, 8);
  } catch {
    return convId.slice(0, 8);
  }
}

export function stripWrappingQuotes(val) {
  if (typeof val !== 'string') return '';
  return val.replace(/^"|"$/g, '').trim();
}

export function readTaskLogPreview(convId, stepIndex, maxLines = 2) {
  try {
    const logPath = join(BRAIN_DIR, convId, '.system_generated', 'tasks', `task-${stepIndex}.log`);
    if (!existsSync(logPath)) return { exists: false, sizeBytes: 0, tailLines: [] };
    const st = statSync(logPath);
    const raw = readFileSync(logPath, 'utf-8');
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    return {
      exists: true,
      sizeBytes: st.size,
      tailLines: lines.slice(-maxLines),
    };
  } catch {
    return { exists: false, sizeBytes: 0, tailLines: [] };
  }
}

export function resolveQuotaForModel(modelLabelOrId, catalogEntry, quotaGroups) {
  const is3p = /claude|sonnet|opus|gpt/i.test(String(modelLabelOrId || ''));
  const group = quotaGroups?.[is3p ? '3p' : 'gemini'] || quotaGroups?.gemini || null;
  const fiveHour = group?.fiveHour || {
    remainingFraction: catalogEntry?.remainingFraction ?? null,
    resetTime: catalogEntry?.resetTime ?? null,
    disabled: false,
  };
  const weekly = group?.weekly || null;
  return {
    groupKey: is3p ? '3p' : 'gemini',
    groupName: group?.displayName || (is3p ? 'Claude & GPT' : 'Gemini Models'),
    fiveHour,
    weekly,
  };
}

export function getSelectedModelFromState() {
  try {
    const stateFile = join(AGY_DIR, 'antigravity_state.pbtxt');
    if (!existsSync(stateFile)) return '';
    const content = readFileSync(stateFile, 'utf-8');
    const m = content.match(/last_selected_agent_model:\s*([A-Za-z0-9_]+)/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

export function readLiveHookState() {
  try {
    if (!existsSync(LIVE_STATE_FILE)) return null;
    return JSON.parse(readFileSync(LIVE_STATE_FILE, 'utf-8'));
  } catch {
    return null;
  }
}
