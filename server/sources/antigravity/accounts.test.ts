// Descoberta das pastas do Antigravity e as contas que viram (sem abrir token nem configuração).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/fixtures';
import { detectAntigravityAccounts, discoverAntigravityDirs, isAntigravityDir } from './accounts';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function home() {
  const tmp = tempDir('habblaud-agy-contas-');
  cleanups.push(tmp.cleanup);
  return tmp.dir;
}

describe('contas do Antigravity', () => {
  it('acha a pasta da CLI e a do app 2.0 que tenham brain/ ou presence/; o resto fica de fora', () => {
    const h = home();
    mkdirSync(join(h, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
    mkdirSync(join(h, '.gemini', 'antigravity', 'presence'), { recursive: true });
    mkdirSync(join(h, '.gemini', 'antigravity-ide'), { recursive: true });
    writeFileSync(join(h, '.gemini', 'antigravity-ide', 'antigravity-oauth-token'), 'x');
    expect(isAntigravityDir(join(h, '.gemini', 'antigravity-ide'))).toBe(false);
    expect(discoverAntigravityDirs({}, h)).toEqual([join(h, '.gemini', 'antigravity-cli'), join(h, '.gemini', 'antigravity')]);
  });

  it('HABBLAUD_ANTIGRAVITY_DIRS substitui a detecção (só pastas que existem)', () => {
    const h = home();
    mkdirSync(join(h, 'agy-trabalho'));
    expect(discoverAntigravityDirs({ HABBLAUD_ANTIGRAVITY_DIRS: '~/agy-trabalho, ~/nao-existe' }, h)).toEqual([join(h, 'agy-trabalho')]);
  });

  it('nome pela pasta, letra e cor livres', () => {
    const h = home();
    const accs = detectAntigravityAccounts([join(h, '.gemini', 'antigravity-cli'), join(h, '.gemini', 'antigravity')], {
      home: h,
      env: {},
      taken: { shorts: ['A'], colors: ['#f08a3c'] },
    });
    expect(accs.map((a) => [a.id, a.name, a.short, a.provider])).toEqual([
      ['antigravity-cli', 'Antigravity CLI', 'G', 'antigravity'],
      ['antigravity', 'Antigravity', 'Y', 'antigravity'],
    ]);
    expect(accs.map((a) => a.color)).not.toContain('#f08a3c');
  });

  it('HABBLAUD_ACCOUNTS com provider antigravity muda nome e letra', () => {
    const h = home();
    const dir = join(h, '.gemini', 'antigravity-cli');
    const env = { HABBLAUD_ACCOUNTS: JSON.stringify([{ provider: 'antigravity', configDir: dir, name: 'agy de casa', short: 'Z' }]) };
    expect(detectAntigravityAccounts([dir], { home: h, env })[0]).toMatchObject({ name: 'agy de casa', short: 'Z' });
  });
});
