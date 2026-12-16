// Contas do Google Antigravity: uma por pasta de dados (`~/.gemini/antigravity-cli` da CLI `agy` e
// `~/.gemini/antigravity` do app Antigravity 2.0; a IDE usa `~/.gemini/antigravity-ide`).
//
// Descoberta: HABBLAUD_ANTIGRAVITY_DIRS (lista separada por vírgula) substitui tudo; senão as três pastas acima que
// tenham cara de pasta do Antigravity (isAntigravityDir). Letra: uma que não colide com as contas já registradas
// (A primeiro). Cor: da paleta, sem repetir. Nome: "Antigravity CLI", "Antigravity" ou "Antigravity IDE".
//
// Privacidade: NUNCA abre token de login (`antigravity-oauth-token`), `settings.json` nem os bancos SQLite: as marcas
// da pasta são conferidas só pela existência.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { ACCOUNT_COLORS, accountIds, expandHome, parseAccountOverrides, type AccountOverride, type DetectedAccount } from '../../accounts/detect';

/** Pastas padrão, na ordem em que entram: CLI, app 2.0, IDE. */
export const DEFAULT_DIR_NAMES = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;

const NAMES: Readonly<Record<string, string>> = {
  'antigravity-cli': 'Antigravity CLI',
  antigravity: 'Antigravity',
  'antigravity-ide': 'Antigravity IDE',
};

function splitList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** A pasta é do Antigravity? `brain/` (as conversas) ou `presence/` (as travas de quem está aberto), só pela existência. */
export function isAntigravityDir(p: string): boolean {
  return isDir(join(p, 'brain')) || isDir(join(p, 'presence'));
}

/**
 * Pastas observadas. HABBLAUD_ANTIGRAVITY_DIRS substitui a detecção e vale como veio (só precisa existir). Senão:
 * `~/.gemini/antigravity-cli`, `~/.gemini/antigravity` e `~/.gemini/antigravity-ide` que passem em isAntigravityDir.
 */
export function discoverAntigravityDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): string[] {
  const override = splitList(env.HABBLAUD_ANTIGRAVITY_DIRS);
  if (override.length) return [...new Set(override.map((p) => expandHome(p, home)))].filter(isDir);
  return DEFAULT_DIR_NAMES.map((name) => join(home, '.gemini', name)).filter(isAntigravityDir);
}

function overridesOf(raw: string | undefined): AccountOverride[] {
  return parseAccountOverrides(raw).filter((o) => o.provider === 'antigravity');
}

function matchOverride(overrides: AccountOverride[], id: string, dir: string, home: string): AccountOverride | undefined {
  const norm = (p: unknown) => (typeof p === 'string' && p.trim() ? expandHome(p, home) : undefined);
  return overrides.find((o) => norm(o.mountDir) === dir) ?? overrides.find((o) => norm(o.configDir) === dir) ?? overrides.find((o) => o.id === id);
}

function letterCandidates(): string[] {
  const out = ['A', 'G', 'Y'];
  for (let i = 0; i < 26; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

/** Nome exibido da pasta: o conhecido ("Antigravity CLI") ou "Antigravity <pasta>". */
export function antigravityName(dir: string): string {
  const base = basename(dir).replace(/^\./, '');
  return NAMES[base] ?? `Antigravity ${base}`;
}

export interface AntigravityDetectOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Letras e cores já usadas por outras contas. */
  taken?: { shorts?: Iterable<string>; colors?: Iterable<string> };
}

/** Uma conta por pasta, na mesma ordem de `dirs`. Sem e-mail (não sai sem ler credencial) e sem plano. */
export function detectAntigravityAccounts(dirs: string[], opts: AntigravityDetectOptions = {}): DetectedAccount[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? (env.HOME || homedir());
  const overrides = overridesOf(env.HABBLAUD_ACCOUNTS);
  const ids = accountIds(dirs);
  const usedShorts = new Set([...(opts.taken?.shorts ?? [])].map((s) => s.toUpperCase()));
  const usedColors = new Set(opts.taken?.colors ?? []);

  const partial = dirs.map((dir, i) => {
    const ov = matchOverride(overrides, ids[i], resolve(dir), home);
    const short = str(ov?.short)?.slice(0, 3);
    return { dir, id: str(ov?.id) ?? ids[i], ov, short: short && !usedShorts.has(short.toUpperCase()) ? short : undefined };
  });
  for (const p of partial) if (p.short) usedShorts.add(p.short.toUpperCase());

  return partial.map((p) => {
    const short = p.short ?? letterCandidates().find((l) => !usedShorts.has(l)) ?? '?';
    usedShorts.add(short.toUpperCase());
    let color = str(p.ov?.color);
    if (!color) {
      color = ACCOUNT_COLORS.find((c) => !usedColors.has(c)) ?? ACCOUNT_COLORS[usedColors.size % ACCOUNT_COLORS.length];
      usedColors.add(color);
    }
    return {
      id: p.id,
      provider: 'antigravity' as const,
      configDir: str(p.ov?.configDir) ?? p.dir,
      short,
      name: str(p.ov?.name) ?? antigravityName(p.dir),
      color,
    };
  });
}
