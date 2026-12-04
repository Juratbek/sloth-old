import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { latestModels } from '../server/latest-models';
import { modelChoices, providerEnv, providerOf, versionEnv } from '../server/models';
import { transcriptFile } from '../server/repos';
import { lastHeader, runHeader } from '../server/runner/exits';
import { runsAs } from '../src/settings/ui';
import { costOf, priceOf } from '../server/pricing';
import { sessionEnv } from '../server/runner/session-env';
import { configure, makeSession, root, wipe } from './harness';

const withKey = { SLOTH_ZAI_TOKEN: 'zai-key' } as NodeJS.ProcessEnv;
const withoutKey = {} as NodeJS.ProcessEnv;

describe('providerOf', () => {
  it('finds a provider by the id the picker offers', () => {
    expect(providerOf('opus')?.id).toBe('anthropic');
    expect(providerOf('glm-5.3-flash')?.id).toBe('zai');
  });
  it('finds one by the price table too, so a versioned id still routes', () => {
    expect(providerOf('claude-opus-5')?.id).toBe('anthropic');
    expect(providerOf('glm-5.3-flash-20260827')?.id).toBe('zai');
  });
  it('claims nothing it does not know, leaving a custom model as Claude Code would run it', () => {
    expect(providerOf('some-local-model')).toBeUndefined();
    expect(providerOf('')).toBeUndefined();
  });
});

describe('providerEnv', () => {
  it('points Claude Code at the provider and hands it the key', () => {
    const env = providerEnv('glm-5.3', withKey);
    expect(env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('zai-key');
  });
  it('maps the aliases a subagent may ask for onto models the provider serves', () => {
    const env = providerEnv('glm-5.3', withKey);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('glm-5.3');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('glm-5.3-flash');
  });
  it('never lets an inherited Anthropic key reach somebody else’s endpoint', () => {
    expect('ANTHROPIC_API_KEY' in providerEnv('glm-5.3', withKey)).toBe(true);
    expect(providerEnv('glm-5.3', withKey).ANTHROPIC_API_KEY).toBeUndefined();
  });
  it('routes nothing for Anthropic’s own models, which need no routing', () => {
    expect(providerEnv('opus', withKey)).toEqual({});
    expect(providerEnv('claude-opus-5', withKey)).toEqual({});
  });
  it('routes nothing for a provider whose key this machine does not have', () => {
    expect(providerEnv('glm-5.3', withoutKey)).toEqual({});
  });
  it('routes nothing for a model it does not know', () => {
    expect(providerEnv('some-local-model', withKey)).toEqual({});
  });
});

describe('modelChoices', () => {
  it('offers every model and marks the ones this environment can reach', () => {
    const on = modelChoices(withKey);
    expect(on.find((c) => c.id === 'opus')?.available).toBe(true);
    expect(on.find((c) => c.id === 'glm-5.3-flash')?.available).toBe(true);
  });
  it('still lists a provider without its key, naming the variable that would turn it on', () => {
    const off = modelChoices(withoutKey);
    const glm = off.find((c) => c.id === 'glm-5.3');
    expect(glm?.available).toBe(false);
    expect(glm?.tokenEnv).toBe('SLOTH_ZAI_TOKEN');
    // Anthropic has no key of its own here: the machine's Claude Code login is what it uses.
    expect(off.find((c) => c.id === 'opus')?.available).toBe(true);
  });
});

describe('pricing a provider’s models', () => {
  it('knows what the provider charges', () => {
    expect(priceOf('glm-5.3')).toMatchObject({ input: 1.4, output: 4.4 });
    expect(priceOf('glm-5.3-flash')).toMatchObject({ input: 0.15, output: 0.5 });
  });
  it('prefers the Flash entry over the family it sits inside', () => {
    expect(priceOf('glm-5.3-flash')?.input).toBe(0.15);
  });
  it('bills a cached prompt at the provider’s own rate, not Anthropic’s', () => {
    // glm-5.3-flash: 1M cached reads at $0.03/M, and a cache write is ordinary input at $0.15/M.
    expect(costOf('glm-5.3-flash', { cache_read_input_tokens: 1_000_000 })).toBeCloseTo(0.03, 6);
    expect(costOf('glm-5.3-flash', { cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(0.15, 6);
  });
});

describe('a session started on another provider', () => {
  const set = (v?: string) => (v === undefined ? delete process.env.SLOTH_ZAI_TOKEN : (process.env.SLOTH_ZAI_TOKEN = v));
  afterEach(() => set(undefined));

  it('is pointed at the provider, and an Anthropic one is left alone', () => {
    configure();
    set('zai-key');
    const glm = sessionEnv(root(), { issue: 1 }, 'glm-5.3-flash', false);
    expect(glm.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(glm.ANTHROPIC_AUTH_TOKEN).toBe('zai-key');
    expect(glm.SLOTH_MODEL).toBe('glm-5.3-flash');
    // The rest of the environment a session lives on is untouched by the routing.
    expect(glm.SLOTH_ISSUE).toBe('1');
    expect(sessionEnv(root(), { issue: 1 }, 'opus', false).ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it('is not pointed anywhere without the provider’s key — it runs as it always did', () => {
    configure();
    expect(sessionEnv(root(), { issue: 1 }, 'glm-5.3-flash', false).ANTHROPIC_BASE_URL).toBeUndefined();
  });
});

describe('the version an alias is held to', () => {
  it('names the variable Claude Code reads for that alias, and none for an alias left at the latest', () => {
    expect(versionEnv({ opus: 'claude-opus-5' })).toEqual({ ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5' });
    expect(versionEnv({ opus: '', fable: 'claude-fable-5-1' })).toEqual({ ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-1' });
    expect(versionEnv({})).toEqual({});
  });
  it('holds nothing that is not a family with versions', () => {
    expect(versionEnv({ 'glm-5.3': 'glm-5.3-flash', nonsense: 'x' })).toEqual({});
  });
  it('reaches the session and its subagents through the environment, the alias itself unchanged', () => {
    configure({ modelVersions: { opus: 'claude-opus-5' } });
    const env = sessionEnv(root(), { issue: 1 }, 'opus', false);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-5');
    expect(env.SLOTH_MODEL).toBe('opus');
    expect(env.SLOTH_TESTER_MODEL).toBe('opus');
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
  });
  it('gives way to another provider’s own mapping of the aliases', () => {
    configure({ modelVersions: { opus: 'claude-opus-5' } });
    process.env.SLOTH_ZAI_TOKEN = 'zai-key';
    try {
      expect(sessionEnv(root(), { issue: 1 }, 'glm-5.3', false).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('glm-5.3');
    } finally {
      delete process.env.SLOTH_ZAI_TOKEN;
    }
  });
  it('is dropped from a saved config when it names no family, and refused when it is not one id', () => {
    expect(configure({ modelVersions: { opus: ' claude-opus-5 ', other: 'x', sonnet: '' } }).modelVersions).toEqual({ opus: 'claude-opus-5' });
    expect(() => configure({ modelVersions: { opus: 'claude-opus-5 --flag' } })).toThrow(/modelVersions\.opus/);
  });
});

describe('what an alias runs as', () => {
  const opus = () => modelChoices(withoutKey, { opus: 'claude-opus-5-5' }).find((c) => c.id === 'opus')!;

  it('is the version it is held to', () => {
    expect(runsAs(opus(), 'claude-opus-5')).toBe('Opus 5');
    // An id the table has not met is still shown as what it is rather than as the bare family.
    expect(runsAs(opus(), 'claude-opus-6')).toBe('opus 6');
  });
  it('is the version it was last seen to run as while left at the latest', () => {
    expect(runsAs(opus())).toBe('Opus 5.5 (latest)');
  });
  it('says only "latest" before any run has shown which that is', () => {
    expect(runsAs(modelChoices(withoutKey).find((c) => c.id === 'opus')!)).toBe('Opus (latest)');
  });
  it('leaves a model that is one model already as it is named', () => {
    expect(runsAs(modelChoices(withoutKey).find((c) => c.id === 'glm-5.3')!)).toBe('GLM-5.3');
  });
});

describe('the run header', () => {
  it('gives back when the newest run began and what it was started on', () => {
    const log = `${runHeader('fable')}first\n=== sloth run 2026-12-04T10:00:00.000Z · opus (claude-opus-5) ===\nsecond\n`;
    expect(lastHeader(log)).toEqual({ at: '2026-12-04T10:00:00.000Z', model: 'opus (claude-opus-5)' });
    expect(lastHeader('no header here')).toBeUndefined();
    expect(lastHeader(undefined)).toBeUndefined();
  });
});

describe('latestModels', () => {
  beforeEach(wipe);
  const turn = (model: string) =>
    JSON.stringify({ type: 'assistant', uuid: `u-${model}`, requestId: `r-${model}`, timestamp: '2026-12-04T10:00:01.000Z', message: { model, usage: { input_tokens: 10, output_tokens: 5 }, content: [] } });
  /** A finished run: its directory with the header it was started under, and the transcript Claude Code left. */
  const ran = (n: number, at: string, startedOn: string, models: string[]) => {
    makeSession('issue', n, { 'run.log': `=== sloth run ${at} · ${startedOn} ===\n`, session_id: `s-${n}` });
    const file = transcriptFile(`s-${n}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${models.map(turn).join('\n')}\n`);
  };

  it('reads each alias off the newest run started on it, past the small model a session spends beside its own', () => {
    configure();
    ran(1, '2026-12-01T10:00:00.000Z', 'opus', ['claude-opus-5']);
    ran(2, '2026-12-03T10:00:00.000Z', 'opus', ['claude-haiku-5-5', 'claude-opus-5-5']);
    ran(3, '2026-12-02T10:00:00.000Z', 'fable', ['claude-fable-5-2']);
    expect(latestModels()).toEqual({ opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' });
  });
  it('learns nothing from a run that was held to a version, or from one whose transcript is gone', () => {
    configure();
    // Their own numbers: a transcript is only ever appended to, and the digest of one is kept between reads.
    ran(11, '2026-12-01T10:00:00.000Z', 'opus', ['claude-opus-5-5']);
    ran(12, '2026-12-03T10:00:00.000Z', 'opus (claude-opus-5)', ['claude-opus-5']);
    makeSession('issue', 13, { 'run.log': '=== sloth run 2026-12-04T10:00:00.000Z · opus ===\n', session_id: 's-missing' });
    expect(latestModels()).toEqual({ opus: 'claude-opus-5-5' });
  });
});
