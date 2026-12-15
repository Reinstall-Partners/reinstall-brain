import { describe, it, expect } from 'vitest';
// @ts-ignore
import { route } from '../tools/delegate.mjs';
// @ts-ignore
import { normalizePolicy, applyPolicy, loadPolicy } from '../tools/model-policy.mjs';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const example = JSON.parse(readFileSync(new URL('../examples/workers.json', import.meta.url), 'utf8'));
const policy = normalizePolicy(example);
const reset = '2099-01-01T00:00:00Z';
const row = (provider: string, instanceId: string, model: string, extra = {}) => ({
  provider, instanceId, model, efforts: ['low', 'medium', 'high'], effortOption: 'effort',
  week: 30, weekReset: reset, five: 30, fiveReset: reset, authenticated: true, ...extra,
});
const catalog = (extra = {}) => [
  row('codex', 'codex', 'gpt-6.3-astra'), row('codex', 'codex', 'gpt-6.2-astra'),
  row('codex', 'codex', 'gpt-6.1-terra'),
  row('claude', 'claudeAgent', 'claude-fable-5-2', extra), row('claude', 'claudeAgent', 'claude-opus-5-5'),
  row('claude', 'claudeAgent', 'claude-sonnet-5-5'), row('claude', 'claudeAgent', 'claude-haiku-5-5'),
  row('antigravity', 'antigravity', 'gemini-4-neon'), row('antigravity', 'antigravity', 'gemini-4-hydrogen'),
  row('antigravity', 'antigravity', 'claude-opus-5-5'), row('antigravity', 'antigravity', 'claude-sonnet-5-5'),
];
const pick = (work: string, extra = {}, input = {}) =>
  route({host: 't3', lead: 'claude', role: 'builder', work, catalog: catalog(extra), policy, ...input});

describe('model policy', () => {
  it('sends each kind of work to its family at medium or low effort', () => {
    expect(pick('strategy').model).toBe('claude-fable-5-2');
    expect(pick('design').model).toBe('gpt-6.3-astra');
    expect(pick('standard').model).toBe('gpt-6.3-astra');
    expect(pick('standard', {}, {catalog: catalog().filter(r => r.provider !== 'codex')}).model).toBe('gemini-4-neon');
    expect(pick('backend').model).toBe('claude-opus-5-5');
    expect(pick('backend').provider).toBe('claude');
    expect(['claude-sonnet-5-5', 'gemini-4-hydrogen']).toContain(pick('mechanical').model);
    for (const work of ['strategy', 'design', 'standard', 'backend', 'mechanical'])
      expect(['low', 'medium']).toContain(pick(work).effort);
    expect(pick('mechanical').effort).toBe('low');
  });

  it('never offers old versions, unlisted models or non-Google Antigravity models', () => {
    const {rows, dropped} = applyPolicy(policy, catalog().map(r => ({...r})));
    const ids = rows.map((r: any) => r.provider + '/' + r.model);
    expect(ids).not.toContain('codex/gpt-6.2-astra');
    expect(ids).not.toContain('codex/gpt-6.1-terra');
    expect(ids).not.toContain('antigravity/claude-opus-5-5');
    expect(ids).not.toContain('antigravity/claude-sonnet-5-5');
    expect(dropped.some((d: any) => /older version/.test(d.reason))).toBe(true);
  });

  it('keeps Fable under its own ceiling and falls back', () => {
    const hot = pick('strategy', {fable: 61, fableReset: reset});
    expect(hot.model).toBe('gpt-6.3-astra');
    expect(hot.alternatives.some((a: any) => /fable/.test(a.model ?? '') || /ceiling/.test(a.reason))).toBe(true);
    expect(pick('strategy', {fable: 20, fableReset: reset}).model).toBe('claude-fable-5-2');
  });

  it('still needs a named reason before high effort', () => {
    expect(() => pick('standard', {}, {highReason: ' '})).not.toThrow();
    expect(pick('standard', {}, {highReason: 'proof of a race'}).effort).toBe('high');
  });

  it('rejects typos and bad values with the field name', () => {
    expect(() => normalizePolicy({models: {opus: {tier: 'great', work: ['design']}}})).toThrow(/models.opus.tier/);
    expect(() => normalizePolicy({models: {opus: {tier: 'best', work: ['coding']}}})).toThrow(/models.opus.work/);
    expect(() => normalizePolicy({modles: {}, models: {opus: {tier: 'best', work: ['design']}}})).toThrow(/unknown key/);
  });

  it('is off without a file, and names the file when it is broken', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp-'));
    try {
      const env = {REINSTALL_BRAIN_CONFIG_DIR: dir};
      expect(loadPolicy(env)).toBeNull();
      writeFileSync(join(dir, 'workers.json'), '{nope');
      expect(() => loadPolicy(env)).toThrow(/workers\.json/);
    } finally { rmSync(dir, {recursive: true, force: true}); }
  });
});
