#!/usr/bin/env node
/**
 * Context Burn Guard — Stop hook
 *
 * Prevents degenerate empty-response loops from silently burning token quota.
 * Created after a 2026-05-05 incident where Opus 4.7 consumed ~$60 CAD in
 * 8 minutes producing zero useful output.
 *
 * Reviewed by GPT 5.5 (Codex) on 2026-05-05. Key revisions from review:
 * - Tightened empty detection from <10 to <=2 output tokens
 * - No stdout pass-through on normal responses (prevents context inflation)
 * - Raised budget default from $5 to $25 for Max plan users
 * - Added 3-tier context saturation (70/85/95%)
 * - Added sliding window for intermittent degenerate detection
 * - Added context growth rate detection (+50K/turn)
 *
 * Config env vars:
 *   CLAUDE_SESSION_BUDGET_USD  — per-session soft budget (default: 25)
 *   CLAUDE_CONTEXT_LIMIT       — override model context limit in tokens
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const METRICS_DIR = path.join(os.homedir(), '.claude', 'metrics');
const BUDGET_DEFAULT_USD = 25.0;
const STALE_HOURS = 48;
const SLIDING_WINDOW_SIZE = 5;

const MODEL_CONTEXT_LIMITS = {
  opus:   1_000_000,
  sonnet: 200_000,
  haiku:  200_000,
};

// --- Helpers ---

function ensureDir(dir) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
}

function getSessionShort() {
  const id = process.env.CLAUDE_SESSION_ID || 'default';
  return id.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '-') || 'default';
}

function getStateFilePath() {
  return path.join(METRICS_DIR, `burn-guard-${getSessionShort()}.json`);
}

function freshState() {
  return {
    session_id_short: getSessionShort(),
    consecutive_empty: 0,
    session_cost_usd: 0,
    turn_count: 0,
    peak_input_tokens: 0,
    prev_input_tokens: 0,
    recent_turns: [],
    started_at: new Date().toISOString(),
    last_updated: new Date().toISOString(),
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(getStateFilePath(), 'utf8');
    const state = JSON.parse(raw);
    const currentShort = getSessionShort();
    if (state.session_id_short && state.session_id_short !== currentShort) {
      return freshState();
    }
    if (state.started_at) {
      const age = Date.now() - new Date(state.started_at).getTime();
      if (age > STALE_HOURS * 3600 * 1000) return freshState();
    }
    if (!Array.isArray(state.recent_turns)) state.recent_turns = [];
    return state;
  } catch {
    return freshState();
  }
}

function saveState(state) {
  ensureDir(METRICS_DIR);
  state.last_updated = new Date().toISOString();
  fs.writeFileSync(getStateFilePath(), JSON.stringify(state, null, 2));
}

function getContextLimit(model) {
  const norm = String(model || '').toLowerCase();
  for (const [key, limit] of Object.entries(MODEL_CONTEXT_LIMITS)) {
    if (norm.includes(key)) return limit;
  }
  return 200_000;
}

function estimateCost(model, inputTokens, outputTokens) {
  const rates = {
    haiku:  { in: 0.8,  out: 4.0  },
    sonnet: { in: 3.0,  out: 15.0 },
    opus:   { in: 15.0, out: 75.0 },
  };
  const norm = String(model || '').toLowerCase();
  let r = rates.sonnet;
  if (norm.includes('haiku')) r = rates.haiku;
  if (norm.includes('opus'))  r = rates.opus;
  return (inputTokens / 1e6) * r.in + (outputTokens / 1e6) * r.out;
}

function cleanupOldStateFiles() {
  try {
    const files = fs.readdirSync(METRICS_DIR);
    const cutoff = Date.now() - STALE_HOURS * 3600 * 1000;
    for (const f of files) {
      if (!f.startsWith('burn-guard-') || !f.endsWith('.json')) continue;
      const fp = path.join(METRICS_DIR, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch { /* skip */ }
    }
  } catch { /* skip */ }
}

// --- Core detection ---

function analyze(input) {
  const usage = input.usage || input.token_usage || {};
  const inputTokens  = Math.max(0, Number(usage.input_tokens  || usage.prompt_tokens    || 0));
  const outputTokens = Math.max(0, Number(usage.output_tokens || usage.completion_tokens || 0));
  const model = String(input.model || process.env.CLAUDE_MODEL || 'unknown');
  const stopReason = input.stop_reason ?? input.stop ?? undefined;

  if (inputTokens === 0) return null;

  const state = loadState();
  const turnCost = estimateCost(model, inputTokens, outputTokens);
  const budget = parseFloat(process.env.CLAUDE_SESSION_BUDGET_USD || String(BUDGET_DEFAULT_USD));
  const contextLimit = parseInt(process.env.CLAUDE_CONTEXT_LIMIT || String(getContextLimit(model)), 10);

  state.turn_count++;
  state.session_cost_usd += turnCost;
  if (inputTokens > state.peak_input_tokens) state.peak_input_tokens = inputTokens;

  state.recent_turns.push({ output: outputTokens, input: inputTokens, stop: stopReason });
  if (state.recent_turns.length > SLIDING_WINDOW_SIZE) {
    state.recent_turns = state.recent_turns.slice(-SLIDING_WINDOW_SIZE);
  }

  const userWarnings = [];
  const modelInstructions = [];

  // === Detection 1: Empty / degenerate response ===
  const isDegenerate = outputTokens <= 2 && inputTokens > 10_000;
  const hasNullStop = stopReason === null || stopReason === 'null';
  const isEmptyLike = (outputTokens <= 5 && hasNullStop) || isDegenerate;

  if (isEmptyLike) {
    state.consecutive_empty++;

    if (state.consecutive_empty === 1) {
      userWarnings.push(
        '',
        '\x1b[33m\x1b[1m  BURN GUARD: Empty response detected\x1b[0m',
        `  Input: ${inputTokens.toLocaleString()} tokens | Output: ${outputTokens} tokens | Cost: $${turnCost.toFixed(2)}`,
        '  If this repeats, run /compact or start a new session.',
        ''
      );
      modelInstructions.push(
        `[BURN-GUARD WARNING] Empty response (${outputTokens} output, ${inputTokens.toLocaleString()} input, $${turnCost.toFixed(2)}). ` +
        `Known degenerate-loop pattern. If you cannot produce output, tell the user to run /compact or start a new session.`
      );
    } else {
      userWarnings.push(
        '',
        `\x1b[31m\x1b[1m  CRITICAL: ${state.consecutive_empty} consecutive empty responses!\x1b[0m`,
        `  Session cost: $${state.session_cost_usd.toFixed(2)} | This turn: $${turnCost.toFixed(2)}`,
        '  \x1b[31mSTRONGLY RECOMMENDED: Start a new session immediately.\x1b[0m',
        ''
      );
      modelInstructions.push(
        `[BURN-GUARD CRITICAL] ${state.consecutive_empty} consecutive empty responses. ` +
        `You are in a degenerate loop. Session cost: $${state.session_cost_usd.toFixed(2)}. ` +
        `Tell the user: "I'm stuck in a degenerate loop. Please start a new session (/clear) to avoid further token burn."`
      );
    }
  } else {
    state.consecutive_empty = 0;
  }

  // === Detection 1b: Sliding window — intermittent empty turns ===
  if (!isEmptyLike && state.recent_turns.length >= 3) {
    const emptyCount = state.recent_turns.filter(
      t => (t.output <= 2 && t.input > 10_000) || (t.output <= 5 && (t.stop === null || t.stop === 'null'))
    ).length;
    if (emptyCount >= 2) {
      userWarnings.push(
        '',
        `\x1b[33m  BURN GUARD: ${emptyCount} empty-like responses in last ${state.recent_turns.length} turns\x1b[0m`,
        ''
      );
    }
  }

  // === Detection 2: High burn ratio ===
  const burnRatio = inputTokens / Math.max(outputTokens, 1);
  if (!isEmptyLike && burnRatio > 2_000 && inputTokens > 100_000) {
    userWarnings.push(
      '',
      `\x1b[33m  BURN GUARD: High burn ratio ${burnRatio.toFixed(0)}:1 | Cost: $${turnCost.toFixed(2)}\x1b[0m`,
      ''
    );
  }

  // === Detection 3: Expensive single turn ===
  if (turnCost >= 5.0) {
    userWarnings.push(
      '',
      `\x1b[31m\x1b[1m  BURN GUARD: Very expensive turn — $${turnCost.toFixed(2)}\x1b[0m`,
      ''
    );
  } else if (turnCost >= 2.0) {
    userWarnings.push(
      '',
      `\x1b[33m  BURN GUARD: Expensive turn — $${turnCost.toFixed(2)}. Consider /compact.\x1b[0m`,
      ''
    );
  }

  // === Detection 4: Context saturation (3-tier) ===
  const contextPct = (inputTokens / contextLimit) * 100;
  if (contextPct > 95) {
    userWarnings.push(
      '',
      `\x1b[31m\x1b[1m  CONTEXT CRITICAL: ${(inputTokens / 1000).toFixed(0)}K / ${(contextLimit / 1000).toFixed(0)}K (${contextPct.toFixed(0)}%)\x1b[0m`,
      '  Run /compact NOW.',
      ''
    );
    modelInstructions.push(
      `[CONTEXT CRITICAL] ${contextPct.toFixed(0)}% of limit. Suggest /compact immediately.`
    );
  } else if (contextPct > 85) {
    userWarnings.push(
      '',
      `\x1b[31m  CONTEXT WARNING: ${(inputTokens / 1000).toFixed(0)}K tokens (${contextPct.toFixed(0)}% of limit)\x1b[0m`,
      ''
    );
  } else if (contextPct > 70) {
    userWarnings.push(
      '',
      `\x1b[33m  CONTEXT: ${(inputTokens / 1000).toFixed(0)}K tokens (${contextPct.toFixed(0)}%) — consider /compact soon\x1b[0m`,
      ''
    );
  }

  // === Detection 5: Context growth rate ===
  if (state.prev_input_tokens > 0) {
    const growth = inputTokens - state.prev_input_tokens;
    if (growth > 50_000) {
      userWarnings.push(
        '',
        `\x1b[33m  BURN GUARD: Context grew +${(growth / 1000).toFixed(0)}K tokens in one turn\x1b[0m`,
        ''
      );
    }
  }
  state.prev_input_tokens = inputTokens;

  // === Detection 6: Session budget ===
  const budgetPct = (state.session_cost_usd / budget) * 100;
  if (state.session_cost_usd > budget) {
    userWarnings.push(
      '',
      `\x1b[31m\x1b[1m  BUDGET EXCEEDED: $${state.session_cost_usd.toFixed(2)} / $${budget.toFixed(2)} (${budgetPct.toFixed(0)}%)\x1b[0m`,
      `  Set CLAUDE_SESSION_BUDGET_USD to adjust.`,
      ''
    );
    modelInstructions.push(
      `[BUDGET EXCEEDED] Session cost $${state.session_cost_usd.toFixed(2)} > budget $${budget.toFixed(2)}.`
    );
  } else if (budgetPct > 80) {
    userWarnings.push(
      '',
      `\x1b[33m  BUDGET: $${state.session_cost_usd.toFixed(2)} / $${budget.toFixed(2)} (${budgetPct.toFixed(0)}%)\x1b[0m`,
      ''
    );
  }

  if (state.turn_count % 50 === 0) cleanupOldStateFiles();
  saveState(state);

  return { userWarnings, modelInstructions };
}

// --- run() export for run-with-flags.js ---

function run(raw) {
  let input;
  try {
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { stdout: '', exitCode: 0 };
  }

  const result = analyze(input);
  if (!result) return { stdout: '', exitCode: 0 };

  const { userWarnings, modelInstructions } = result;

  if (userWarnings.length === 0 && modelInstructions.length === 0) {
    return { stdout: '', exitCode: 0 };
  }

  const output = { exitCode: 0 };
  if (userWarnings.length > 0) output.stderr = userWarnings.join('\n');
  output.stdout = modelInstructions.length > 0 ? modelInstructions.join('\n') : '';

  return output;
}

module.exports = { run };
