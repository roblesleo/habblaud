// Cota do plano do Antigravity (janelas de 5 h e semanal), a partir da saída de `agy usage --json` gravada em
// `<HABBLAUD_USAGE_DIR>/antigravity/<pasta>.json` por um agendador de fora (o Habblaud não roda o `agy`: o comando
// consulta os servidores do Google com a conta da CLI). Vale o grupo dos modelos Gemini; sem ele, o primeiro grupo.
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AccountUsage, UsageWindow } from '../../../shared/types';
import { toEpochMs } from '../../accounts/usage';

/** Arquivo maior que isto não é a saída do `agy usage` (~2 KB). */
const MAX_FILE_BYTES = 256 * 1024;

interface Bucket {
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

function windowOf(b: Bucket): UsageWindow | undefined {
  const rest = b.remaining_fraction;
  if (typeof rest !== 'number' || !Number.isFinite(rest)) return undefined;
  const used = Math.round((1 - Math.min(1, Math.max(0, rest))) * 1000) / 10;
  const w: UsageWindow = { utilization: used };
  const resets = toEpochMs(b.reset_time);
  if (resets !== undefined) w.resetsAt = resets;
  return w;
}

/** Saída de `agy usage --json` -> AccountUsage ('antigravity'). `fetchedAt` = quando o arquivo foi gravado. */
export function parseAgyUsage(raw: string, fetchedAt: number): AccountUsage | undefined {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const groups = (j as { command?: { data?: { groups?: unknown } } } | null)?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) return undefined;
  const group = (groups.find((g) => /gemini/i.test(String((g as { name?: unknown })?.name ?? ''))) ?? groups[0]) as { buckets?: unknown };
  if (!Array.isArray(group?.buckets)) return undefined;
  const usage: AccountUsage = { source: 'antigravity', fetchedAt };
  for (const b of group.buckets as Bucket[]) {
    const w = windowOf(b);
    if (!w) continue;
    if (b.window === '5h') usage.fiveHour = w;
    else if (b.window === 'weekly') usage.sevenDay = w;
  }
  return usage.fiveHour || usage.sevenDay ? usage : undefined;
}

/** Caminho do arquivo da cota de uma pasta do Antigravity (`antigravity-cli` -> `<usageDir>/antigravity/antigravity-cli.json`). */
export function agyUsagePath(usageDir: string, antigravityDir: string): string {
  return join(usageDir, 'antigravity', `${basename(antigravityDir)}.json`);
}

/** Lê o arquivo da cota, com cache pela assinatura (tamanho + data). */
export class AgyUsageReader {
  private cache = new Map<string, { size: number; mtimeMs: number; usage?: AccountUsage }>();

  read(path: string, now: number): AccountUsage | undefined {
    let size: number;
    let mtimeMs: number;
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      this.cache.delete(path);
      return undefined;
    }
    const cached = this.cache.get(path);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.usage;
    let usage: AccountUsage | undefined;
    try {
      usage = parseAgyUsage(readFileSync(path, 'utf8'), Math.min(now, Math.round(mtimeMs)));
    } catch {
      usage = undefined;
    }
    // Arquivo pela metade (o agendador grava com tmp + rename, mas por garantia): vale a última leitura boa.
    if (!usage && cached?.usage) return cached.usage;
    this.cache.set(path, { size, mtimeMs, usage });
    return usage;
  }
}
