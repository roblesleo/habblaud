import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyUsageReader, agyUsagePath, parseAgyUsage } from './usage';

/** Saída real de `agy usage --json` (resumida). */
const OUT = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.6485642790794373, reset_time: '2026-12-20T01:05:35Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9364444017410278, reset_time: '2026-12-18T16:00:09Z' },
          ],
        },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }, { id: '3p-5h', window: '5h', remaining_fraction: 1 }] },
      ],
    },
  },
});

describe('parseAgyUsage', () => {
  it('a cota dos modelos Gemini vira o uso de 5 h e da semana (usado = 1 - restante)', () => {
    expect(parseAgyUsage(OUT, 1000)).toEqual({
      source: 'antigravity',
      fetchedAt: 1000,
      fiveHour: { utilization: 6.4, resetsAt: Date.parse('2026-12-18T16:00:09Z') },
      sevenDay: { utilization: 35.1, resetsAt: Date.parse('2026-12-20T01:05:35Z') },
    });
  });

  it('sem o grupo Gemini vale o primeiro; janela sem data de reinício fica sem resetsAt', () => {
    const out = JSON.stringify({ command: { data: { groups: [{ name: 'Outros', buckets: [{ window: '5h', remaining_fraction: 1 }] }] } } });
    expect(parseAgyUsage(out, 5)).toEqual({ source: 'antigravity', fetchedAt: 5, fiveHour: { utilization: 0 } });
  });

  it('saída sem grupos, sem números ou quebrada: nada', () => {
    expect(parseAgyUsage('{"status":"ERROR"}', 0)).toBeUndefined();
    expect(parseAgyUsage(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h' }] }] } } }), 0)).toBeUndefined();
    expect(parseAgyUsage('{"command":', 0)).toBeUndefined();
  });
});

describe('AgyUsageReader', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('lê o arquivo da conta pela pasta do Antigravity, usa a data do arquivo e guarda a última leitura boa', () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-agy-usage-'));
    const path = agyUsagePath(dir, '/home/x/.gemini/antigravity-cli');
    expect(path).toBe(join(dir, 'antigravity', 'antigravity-cli.json'));
    const reader = new AgyUsageReader();
    expect(reader.read(path, 0)).toBeUndefined();

    mkdirSync(join(dir, 'antigravity'));
    writeFileSync(path, OUT);
    utimesSync(path, 2000, 2000);
    expect(reader.read(path, 3_000_000)).toMatchObject({ fetchedAt: 2_000_000, fiveHour: { utilization: 6.4 } });

    writeFileSync(path, '{"command":');
    utimesSync(path, 2100, 2100);
    expect(reader.read(path, 3_000_000)).toMatchObject({ fetchedAt: 2_000_000 });

    rmSync(path);
    expect(reader.read(path, 3_000_000)).toBeUndefined();
  });
});
