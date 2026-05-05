# claude-code-burn-guard

A Claude Code Stop hook that detects degenerate response loops and prevents them from silently burning your token quota.

## The Problem

On 2026-05-05, Claude Opus 4.7 entered an empty-response loop during a large-context session. The model returned responses with `stop_reason: null` and zero output tokens — but each turn still billed the full input token cost (~15MB of context). Three empty responses consumed an entire daily quota (~$60 CAD) in 8 minutes, with zero useful output.

This hook ensures that can never happen silently again.

## What It Detects

| Detection | Trigger | Action |
|-----------|---------|--------|
| **Empty response** | output_tokens <= 2, input > 10K (or stop_reason null) | Warning on first, critical on consecutive |
| **Intermittent empty** | 2+ empty-like turns in a sliding window of 5 | Warning |
| **High burn ratio** | input:output > 2000:1, input > 100K | Warning |
| **Expensive turn** | Estimated cost > $2 (warning) or > $5 (critical) | Warning / Critical |
| **Context saturation** | Input tokens > 70% / 85% / 95% of model limit | 3-tier escalating alerts |
| **Context growth rate** | Input grew +50K tokens in one turn | Warning |
| **Session budget** | Cumulative cost exceeds configurable limit | Warning at 80%, critical when exceeded |

## How It Works

The hook runs after every assistant response (Stop event). It:

1. Reads token usage from the hook's stdin (JSON)
2. Tracks state per session in `~/.claude/metrics/burn-guard-<session>.json`
3. Outputs warnings to **stderr** (visible to the user in the terminal)
4. Outputs instructions to **stdout** (fed back to the model on the next turn, telling it to stop or suggest /compact)
5. On normal responses: produces **no stdout** — zero context inflation

The model-facing instructions are firm. On consecutive empty responses, the hook tells the model to output a specific message asking the user to start a new session, rather than attempting to recover from a saturated context.

## Installation

### With Everything Claude Code (ECC) plugin

Copy `context-burn-guard.js` to your hooks directory:

```bash
cp context-burn-guard.js ~/.claude/scripts/hooks/
```

Add the following entry to the **beginning** of the `Stop` array in `~/.claude/hooks/hooks.json`:

```json
{
  "matcher": "*",
  "hooks": [
    {
      "type": "command",
      "command": "node \"${CLAUDE_PLUGIN_ROOT}/scripts/hooks/run-with-flags.js\" \"stop:context-burn-guard\" \"scripts/hooks/context-burn-guard.js\" \"minimal,standard,strict\""
    }
  ],
  "description": "Detect empty-response loops, context saturation, and budget overruns to prevent token burn"
}
```

Place it **first** in the Stop array so it runs before other hooks.

### Standalone (without ECC)

Add to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/scripts/hooks/context-burn-guard.js"
          }
        ]
      }
    ]
  }
}
```

For standalone use, the hook reads stdin and writes to stdout/stderr directly. The `run()` export is for ECC's `run-with-flags.js` runner; standalone invocation uses the same logic.

## Configuration

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `CLAUDE_SESSION_BUDGET_USD` | `25` | Per-session soft budget in USD. Warns at 80%, alerts when exceeded. |
| `CLAUDE_CONTEXT_LIMIT` | Auto-detect by model | Override the model's context limit in tokens. |

The hook auto-detects context limits per model:

| Model | Default Limit |
|-------|--------------|
| Opus | 1,000,000 |
| Sonnet | 200,000 |
| Haiku | 200,000 |

## State Files

Per-session state is stored at `~/.claude/metrics/burn-guard-<session_id>.json`. These files:

- Track consecutive empty response count, cumulative session cost, turn count, peak input tokens, and a sliding window of recent turns
- Auto-reset when a different session reuses the same short ID
- Auto-cleanup files older than 48 hours (checked every 50 turns)

## Design Decisions

**Why output_tokens <= 2 instead of 0?** The original incident had exactly 0 output tokens, but edge cases exist where 1-2 tokens are emitted (e.g., a partial stop). The threshold was tightened from an initial `< 10` after review by GPT 5.5 flagged false positives on short model acknowledgments like "Done."

**Why no stdout on normal responses?** An earlier design passed through the raw stdin JSON. GPT 5.5's review identified this as a context inflation risk — every turn would inject hook metadata into the model's context. The hook now returns empty stdout on normal turns.

**Why $25 default budget?** Power users on Max plans routinely run 3-5 hour architecture sessions that cost $20-50. The initial $5 default would have caused alert fatigue. The budget is a soft warning, not a hard stop.

**Why 3-tier context saturation?** A single threshold misses the progression. At 70% you should plan ahead; at 85% you should act soon; at 95% you're in danger of the exact failure mode this hook was built to prevent.

## Requirements

- Node.js (any version that ships with Claude Code)
- Claude Code CLI
- Optional: Everything Claude Code plugin (for `run-with-flags.js` integration and hook profiles)

## License

MIT
