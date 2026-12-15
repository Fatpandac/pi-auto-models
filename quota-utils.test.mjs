import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as quotaUtils from './quota-utils.ts';
import { hasExplicitModelFlag } from './startup-utils.ts';

const { getPassiveRateLimitCooldownMs, isProviderRateLimitError, isRateLimitInfoStale, parseCooldownMs } = quotaUtils;

test('detects an explicitly selected startup model', () => {
  assert.equal(hasExplicitModelFlag(['--model', 'anthropic/claude-sonnet-4-6']), true);
  assert.equal(hasExplicitModelFlag(['--model=openai-codex/gpt-5.5']), true);
});

test('ignores model-like prompt text after the option separator', () => {
  assert.equal(hasExplicitModelFlag(['--', '--model', 'is mentioned in this prompt']), false);
});

test('an explicit startup model disables automatic session-start switching', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const sessionStart = source.match(/pi\.on\("session_start"[\s\S]*?pi\.on\("agent_end"/)?.[0] ?? '';

  assert.match(source, /autoSwitchEnabled = !hasExplicitModelFlag\(process\.argv\.slice\(2\)\)/);
  assert.match(sessionStart, /if \(!autoSwitchEnabled\) \{[\s\S]*refreshQuotaStatus\(ctx, true\)[\s\S]*return;/);
});

test('avoids Claude when passive 5h utilization is effectively exhausted', () => {
  const now = 1_700_000_000_000;
  const resetSeconds = now / 1000 + 60;

  assert.equal(
    getPassiveRateLimitCooldownMs({ utilization: '0.99', status: 'allowed_warning', reset: String(resetSeconds) }, now),
    60_000,
  );
});

test('does not avoid Claude for lower passive utilization warnings', () => {
  assert.equal(getPassiveRateLimitCooldownMs({ utilization: '0.98', status: 'allowed_warning' }, 1_700_000_000_000), 0);
});

test('treats live Claude usage below 100% as available', () => {
  const usage = { limits: [{ percent: 5 }, { percent: 14 }, { percent: 26 }] };

  assert.equal(quotaUtils.isClaudeUsageAvailable?.(usage), true);
});

test('treats passive rate limit data older than its window as stale', () => {
  const now = 1_700_000_000_000;

  assert.equal(isRateLimitInfoStale({ capturedAt: now - 5 * 60 * 60 * 1000 - 1 }, now), true);
  assert.equal(isRateLimitInfoStale({ capturedAt: now - 60_000 }, now), false);
});

test('/usage hides stale passive Claude quota snapshots', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /isRateLimitInfoStale/);
  assert.match(source, /Quota unknown/);
  assert.match(source, /Stale data/);
});

test('falls back when 429 reset header is already stale', () => {
  const now = 1_700_000_000_000;

  assert.equal(parseCooldownMs({ 'anthropic-ratelimit-unified-5h-reset': String(now / 1000 - 60) }, now, 1234), 1234);
});

test('detects provider rate limit errors without response headers', () => {
  assert.equal(isProviderRateLimitError('429 {"error":{"type":"rate_limit_error"}}'), true);
  assert.equal(isProviderRateLimitError('Codex error: The usage limit has been reached'), true);
  assert.equal(isProviderRateLimitError('You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.'), true);
  assert.equal(isProviderRateLimitError('Retry failed after 2 attempts: Retry cancelled'), false);
});

test('message_end caches Anthropic 429 errors when headers are unavailable', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /pi\.on\("message_end"/);
  assert.match(source, /isProviderRateLimitError/);
});

test('message_end does not invent a reset time when headers are unavailable', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /existingReset/);
  assert.doesNotMatch(source, /reset: String\(Math\.ceil\(\(Date\.now\(\) \+ cooldownMs\)/);
});

test('/usage shows visible loading while querying', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /pi\.registerCommand\("usage"/);
  assert.doesNotMatch(source, /pi\.registerCommand\("quota"/);
  assert.match(source, /ui\.setStatus\("auto-model-usage", .*Checking quota/);
  assert.match(source, /finally \{[\s\S]*ui\.setStatus\("auto-model-usage", undefined\);/);
  assert.match(source, /ui\.setWorkingVisible\(true\);[\s\S]*finally \{[\s\S]*ui\.setWorkingVisible\(true\);/);
  assert.doesNotMatch(source, /ui\.setWorkingVisible\(false\);/);
});

test('session start unhides the built-in working loader after reload', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /pi\.on\("session_start", async \(_event, ctx\) => \{\n\s+ctx\.ui\.setWorkingVisible\(true\);/);
});

test('session start rechecks live primary usage (Claude or Codex) even without a cached limit', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const sessionStart = source.match(/pi\.on\("session_start"[\s\S]*?pi\.on\("message_end"/)?.[0] ?? '';
  const helper = source.match(/async function fetchLiveCooldownMs[\s\S]*?\n\}/)?.[0] ?? '';

  assert.match(sessionStart, /claudeCooldownMs > 0/);
  assert.match(sessionStart, /fetchLiveCooldownMs\(CLAUDE_PROVIDER\)/);
  assert.match(sessionStart, /clearProviderRateLimit/);
  assert.match(helper, /isClaudeUsageAvailable/);
  assert.match(helper, /codexCooldownMs\(await fetchCodexUsage/);
});

test('codexCooldownMs reads live Codex limit state', () => {
  const now = 1_000_000_000_000;
  const win = (used, resetIn) => ({ used_percent: used, limit_window_seconds: 18000, reset_after_seconds: resetIn, reset_at: now / 1000 + resetIn });
  assert.equal(quotaUtils.codexCooldownMs(null, now), undefined);
  assert.equal(quotaUtils.codexCooldownMs({ rate_limit: { allowed: true, limit_reached: false, primary_window: win(40, 100) } }, now), 0);
  // exhausted 5h window governs, not the far-off weekly one at 16%
  assert.equal(quotaUtils.codexCooldownMs({ rate_limit: { allowed: false, limit_reached: true, primary_window: win(100, 3095), secondary_window: win(16, 589895) } }, now), 3095_000);
  assert.equal(quotaUtils.codexCooldownMs({ rate_limit: { allowed: false, limit_reached: true } }, now), 5 * 3600_000);
});

test('formatWindowLabel labels windows by real duration, not position', async () => {
  const { formatWindowLabel } = await import('./format.ts');
  assert.equal(formatWindowLabel(5 * 3600), '5h');
  assert.equal(formatWindowLabel(7 * 24 * 3600), 'Weekly');
  assert.equal(formatWindowLabel(30 * 24 * 3600), '30d');
});

test('picks 5h usage for the status bar when both subscription windows exist', () => {
  const { claudeStatusQuota, codexStatusQuota } = quotaUtils;

  assert.deepEqual(
    claudeStatusQuota({ limits: [{ kind: 'weekly_all', percent: 80 }, { kind: 'session', percent: 42.4 }] }),
    { label: '5h', percent: 42 },
  );
  assert.deepEqual(
    codexStatusQuota({
      rate_limit: {
        primary_window: { used_percent: 13.6, limit_window_seconds: 5 * 3600, reset_after_seconds: 3600 },
        secondary_window: { used_percent: 70, limit_window_seconds: 7 * 24 * 3600, reset_after_seconds: 5 * 24 * 3600 },
      },
    }),
    { label: '5h', percent: 14 },
  );
});

test('falls back to weekly usage when the current subscription has no live 5h window', () => {
  const { claudeStatusQuota, codexStatusQuota } = quotaUtils;

  assert.deepEqual(claudeStatusQuota({ limits: [{ kind: 'weekly_all', percent: 80.2 }] }), {
    label: 'Weekly',
    percent: 80,
  });
  // Codex may retain the old 5h duration while only the weekly window is live.
  assert.deepEqual(
    codexStatusQuota({
      rate_limit: { primary_window: { used_percent: 13, limit_window_seconds: 5 * 3600, reset_after_seconds: 6 * 24 * 3600 } },
    }),
    { label: 'Weekly', percent: 13 },
  );
});

test('status bar shows current subscription usage and handles API-key accounts without limits', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /setStatus\(QUOTA_STATUS_KEY/);
  assert.match(source, /isUsingOAuth\?\.\(model\) === false/);
  assert.match(source, /∞ \(API key\)/);
  assert.match(source, /pi\.on\("agent_end"/);
});

test('switching models immediately refreshes the selected provider quota', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const modelSelect = source.match(/pi\.on\("model_select"[\s\S]*?\n\s*\}\);/)?.[0] ?? '';

  assert.match(modelSelect, /refreshQuotaStatus\(ctx, true/);
  assert.match(source, /ctx\.model\?\.provider !== provider/);
  // Quota lookup must not block the model switch.
  assert.doesNotMatch(modelSelect, /await refreshQuotaStatus/);
  assert.match(modelSelect, /catch\(\(\) => \{\}\)/);
});

test('/usage renders each provider account once', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

  assert.match(source, /new Set\(\[CLAUDE_PROVIDER, FALLBACK_PROVIDER\]\)/);
  assert.match(source, /lines\.push\(`── Account \(\$\{provider\}\) ──`\)/);
});

test('/usage selects the usage API by provider, not primary/fallback slot', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const usageCommand = source.match(/pi\.registerCommand\("usage"[\s\S]*?\/\/ ── \/auto-model/)?.[0] ?? '';

  assert.match(usageCommand, /provider === DEFAULT_PRIMARY_PROVIDER[\s\S]*fetchClaudeUsage/);
  assert.match(usageCommand, /provider === DEFAULT_FALLBACK_PROVIDER[\s\S]*fetchCodexUsage/);
});

test('Codex usage uses the working wham endpoint', () => {
  const source = readFileSync(new URL('./quota-data.ts', import.meta.url), 'utf8');

  assert.match(source, /chatgpt\.com\/backend-api\/wham\/usage/);
});

test('/usage renders whatever Codex windows exist even without a 5h window', () => {
  const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(source, /codexWindows/);
  assert.doesNotMatch(source, /codexPrimary/);
});

test('Codex usage shows no 5h activity and labels long-reset window as weekly', async () => {
  const format = await import('./format.ts');
  const lines = format.formatCodexUsageLines?.([
    {
      used_percent: 13,
      limit_window_seconds: 5 * 3600,
      reset_after_seconds: 6 * 24 * 3600,
      reset_at: 1784523154,
    },
  ], 'pro');

  assert.equal(lines?.[0], '  📈 5h: no recent activity');
  assert.match(lines?.[1] ?? '', /^  📈 Weekly \[███░{17}\]  13% \(pro\) · resets /);
  assert.equal(lines?.length, 2);
});

test('Codex usage accepts null additional limits from the live API', async () => {
  const format = await import('./format.ts');

  assert.doesNotThrow(() => format.formatCodexUsageLines([], 'pro', null));
});

test('live usage fetches time out so session start cannot hang', () => {
  const source = readFileSync(new URL('./quota-data.ts', import.meta.url), 'utf8');
  for (const fn of ['fetchCodexUsage', 'fetchClaudeUsage']) {
    const body = source.match(new RegExp(`export async function ${fn}[\\s\\S]*?\\n\\}`))?.[0] ?? '';
    assert.match(body, /signal: AbortSignal\.timeout\(USAGE_FETCH_TIMEOUT_MS\)/, fn);
  }
});
