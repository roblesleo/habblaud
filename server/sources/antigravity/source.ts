// Fonte de agentes do Google Antigravity (AgentSource 'antigravity'): a CLI `agy` e o app Antigravity 2.0. Opcional e
// desligada por padrão (HABBLAUD_ANTIGRAVITY=1 liga). Só lê arquivos; nada é escrito na pasta do Antigravity e nada
// passa pela rede.
//
// Quem está aberto: `presence/<conversa>.lock` fica travado (flock) enquanto a conversa está aberta. A trava é só
// SONDADA (a mesma sondagem do Codex, codex/locks.ts), nunca adquirida. Onde não dá para ver a trava (macOS, Docker),
// vale o transcript modificado nos últimos RECENT_MS.
//
// Em que sala: a pasta do projeto não está no transcript. Vem de `cache/last_conversations.json` (a última conversa
// de cada pasta, só a CLI), senão dos logs recentes da CLI (`workspaceDirs=[...]` do processo que abriu a conversa),
// senão do `Cwd` do último comando rodado. Sem nada disso (o app 2.0 guarda a pasta só no SQLite), a pasta pessoal.
//
// O que está fazendo: o transcript (`brain/<conversa>/.system_generated/logs/transcript.jsonl`), lido do ponto onde
// parou. Pedido, ferramenta em andamento, fim do turno, modelo e tokens (entrada + cache lido; saída). Uma pergunta
// pendente (`ask_question`) levanta a mão; o pedido de permissão de um comando não é gravado, então não aparece.
//
// Agentes externos: quem já manda o Antigravity por POST /api/external/events (ganchos) não ganha personagem
// duplicado. Ao entrar no escritório, a conversa é reivindicada (`onClaim`) e o agente externo da mesma conversa sai;
// os eventos seguintes dela são ignorados pela fonte externa (`claims`).
import { readNewLines } from '../grok/read';
import { tr } from '../../../shared/i18n';
import type { SourceInfo } from '../../../shared/types';
import type { DetectedAccount } from '../../accounts/detect';
import type { AccountsService } from '../../accounts/service';
import { detectDocker } from '../../config';
import { errMsg, log } from '../../log';
import type { Office } from '../../model/office';
import { createLockProber, type LockProber, type LockState } from '../codex/locks';
import type { AgentSource } from '../source';
import { detectAntigravityAccounts, discoverAntigravityDirs } from './accounts';
import { AgyUsageReader, agyUsagePath } from './usage';
import {
  applyStep,
  CONVERSATION_ID_RE,
  emptyState,
  isWaiting,
  listPresence,
  mtimeOf,
  parseStep,
  presencePath,
  readCliLog,
  readLastConversations,
  recentCliLogs,
  transcriptPath,
  type ConversationState,
  type StepEvent,
} from './read';

/** Conversa fechada (trava solta) por este tempo: sai do escritório. */
export const GONE_MS = 5_000;
/** Intervalo da varredura. */
export const POLL_MS = 1_000;
/** Sem como ver a trava: aberta = transcript modificado há menos disto. */
export const RECENT_MS = 10 * 60_000;
/** Logs da CLI modificados há menos disto entram na busca da pasta. */
export const LOG_WINDOW_MS = 48 * 3_600_000;
/** Intervalo da releitura da cota. */
export const USAGE_MS = 5_000;
/** Transcript lido de uma vez no máximo (o resto do começo fica de fora dos tokens). */
const READ_MAX = 32 * 1_048_576;

const MAIN_ROLE = tr('Agente principal (Antigravity)');

export interface AntigravitySourceOptions {
  accounts: AccountsService;
  office: Office;
  dirs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  /** Sondagem das travas de presença; os testes injetam. */
  lockProber?: LockProber;
  pollMs?: number;
  /** Uma conversa entrou no escritório: o agente externo da mesma conversa (ganchos) deve sair. */
  onClaim?: (conversationId: string) => void;
  /** Pasta do uso (HABBLAUD_USAGE_DIR): a cota vem de `<pasta>/antigravity/<conta>.json` (`agy usage --json`). */
  usageDir?: string;
}

interface Track {
  key: string;
  account: Account;
  /** O id como está no nome da trava (o `conversationId` vai em minúsculas). */
  rawId: string;
  conversationId: string;
  transcript: string;
  offset: number;
  state: ConversationState;
  cwd?: string;
  /** A pasta veio de um arquivo do Antigravity (não do `Cwd` de um comando nem da pasta pessoal). */
  cwdSure: boolean;
  missingSince?: number;
  inOffice: boolean;
  /** Já registrado como esperando (para não repetir setStatus). */
  waiting: boolean;
}

interface Account {
  id: string;
  dir: string;
  open: number;
}

export class AntigravitySource implements AgentSource {
  readonly provider = 'antigravity' as const;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly prober: LockProber;
  private readonly home: string;
  private accs: Account[] = [];
  private detected: DetectedAccount[] = [];
  private tracks = new Map<string, Track>();
  /** Pastas lidas dos logs da CLI, por arquivo (relido só quando cresce). */
  private logCache = new Map<string, { size: number; map: Map<string, string> }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly usageReader = new AgyUsageReader();
  private usageReadAt = -Infinity;

  constructor(private readonly opts: AntigravitySourceOptions) {
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? POLL_MS;
    const env = opts.env ?? process.env;
    this.home = opts.home ?? env.HOME ?? '';
    this.prober = opts.lockProber ?? createLockProber({ platform: process.platform, inDocker: detectDocker(env) });
    const dirs = opts.dirs ?? discoverAntigravityDirs(env, this.home);
    const taken = opts.accounts.allEntries();
    this.detected = detectAntigravityAccounts([...dirs], {
      env,
      home: this.home,
      taken: { shorts: taken.map((e) => e.detected.short), colors: taken.map((e) => e.detected.color) },
    });
    const entries = opts.accounts.setProviderAccounts(
      'antigravity',
      dirs.map((dir, i) => ({ dir, detected: this.detected[i] })),
    );
    this.accs = entries.map((e) => ({ id: e.id, dir: e.dir, open: 0 }));
  }

  start(): void {
    this.stopped = false;
    this.opts.office.beginBoot();
    try {
      this.poll();
    } finally {
      this.opts.office.endBoot();
    }
    this.timer = setInterval(() => this.safePoll(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A conversa está no escritório por esta fonte (a fonte externa ignora os eventos dela). */
  claims(conversationId: string): boolean {
    const id = conversationId.toLowerCase();
    for (const t of this.tracks.values()) if (t.inOffice && t.missingSince === undefined && t.conversationId === id) return true;
    return false;
  }

  private safePoll(): void {
    if (this.stopped) return;
    try {
      this.poll();
    } catch (err) {
      log.warn(tr('Antigravity: falha na varredura ({0}).', [errMsg(err)]));
    }
  }

  /** Um ciclo: quem está aberto, o que cada um faz, quem saiu. Público para os testes. */
  poll(): void {
    const now = this.now();
    const live = new Set<string>();
    for (const acc of this.accs) {
      const probe = this.prober.snapshot?.() ?? ((p: string) => this.prober.probe(p));
      let open = 0;
      for (const raw of listPresence(acc.dir)) {
        const id = raw.toLowerCase();
        if (!this.isOpen(probe(presencePath(acc.dir, raw)), acc.dir, raw, now)) continue;
        const key = this.sync(acc, raw, id, now);
        if (key) {
          live.add(key);
          open++;
        }
      }
      acc.open = open;
    }
    this.refreshUsage(now);
    for (const [key, track] of this.tracks) {
      if (live.has(key)) {
        delete track.missingSince;
        continue;
      }
      if (track.missingSince === undefined) {
        track.missingSince = now;
        // A CLI grava os últimos passos e solta a trava quase juntos: uma última leitura pega o fim do turno.
        if (track.inOffice) this.sync(track.account, track.rawId, track.conversationId, now);
      }
      if (now - track.missingSince < GONE_MS) continue;
      if (track.inOffice) this.opts.office.closeMain(key);
      this.tracks.delete(key);
    }
  }

  /** A cota de cada conta, do arquivo do `agy usage` (sem o arquivo, a conta fica sem dados de uso). */
  private refreshUsage(now: number): void {
    const dir = this.opts.usageDir;
    if (!dir || now - this.usageReadAt < USAGE_MS) return;
    this.usageReadAt = now;
    for (const acc of this.accs) {
      const usage = this.usageReader.read(agyUsagePath(dir, acc.dir), now);
      if (usage) this.opts.accounts.setUsage(acc.id, usage);
      else this.opts.accounts.clearUsage(acc.id, 'antigravity');
    }
  }

  private isOpen(state: LockState, dir: string, rawId: string, now: number): boolean {
    if (state === 'held') return true;
    if (state === 'free') return false;
    // Sem como ver a trava: aberta se a conversa mexeu há pouco.
    const mtime = mtimeOf(transcriptPath(dir, rawId));
    return mtime !== undefined && now - mtime < RECENT_MS;
  }

  /** A pasta do projeto da conversa, pelos arquivos do Antigravity. */
  private cwdFromFiles(acc: Account, id: string, now: number): string | undefined {
    const last = readLastConversations(acc.dir).get(id);
    if (last) return last;
    for (const logFile of recentCliLogs(acc.dir, now - LOG_WINDOW_MS)) {
      let cached = this.logCache.get(logFile.path);
      if (!cached || cached.size !== logFile.size) {
        cached = { size: logFile.size, map: readCliLog(logFile.path, logFile.size) };
        this.logCache.set(logFile.path, cached);
      }
      const cwd = cached.map.get(id);
      if (cwd) return cwd;
    }
    return undefined;
  }

  private sync(acc: Account, rawId: string, id: string, now: number): string | undefined {
    if (!CONVERSATION_ID_RE.test(rawId)) return undefined;
    const key = `${acc.id}:${id}`;
    let track = this.tracks.get(key);
    if (!track) {
      track = {
        key,
        account: acc,
        rawId,
        conversationId: id,
        transcript: transcriptPath(acc.dir, rawId),
        offset: 0,
        state: emptyState(),
        cwdSure: false,
        inOffice: false,
        waiting: false,
      };
      this.tracks.set(key, track);
    }
    const read = readNewLines(track.transcript, track.offset, READ_MAX);
    const events: StepEvent[] = [];
    if (read) {
      // Arquivo menor que o já lido: foi reescrito; recomeça.
      if (read.size < track.offset) track.state = emptyState();
      for (const line of read.lines) {
        const step = parseStep(line);
        if (step) events.push(...applyStep(track.state, step, now));
      }
      track.offset = read.offset;
    }
    if (!track.cwdSure) {
      const sure = this.cwdFromFiles(acc, id, now);
      if (sure) {
        track.cwd = sure;
        track.cwdSure = true;
      } else {
        track.cwd = track.state.cwdHint ?? this.home;
      }
    }
    const cwd = track.cwd;
    if (!cwd) return undefined;
    const state = track.state;
    const office = this.opts.office;

    if (!track.inOffice) {
      office.addMain({
        id: key,
        provider: 'antigravity',
        account: acc.id,
        sessionId: id,
        cwd,
        role: MAIN_ROLE,
        startedAt: state.firstAt ?? now,
        status: state.status,
      });
      track.inOffice = true;
      if (state.status === 'working' && state.current) {
        office.addActivity(key, { id: `${key}#${state.current.id}`, at: state.current.at, ...state.current.desc }, true, { feed: false });
      }
      this.opts.onClaim?.(id);
    } else {
      const info = office.get(key);
      if (!info || info.status === 'done' || info.status === 'offline') return key;
      office.moveMain(key, cwd);
      for (const e of events) {
        const tool = e.type === 'tool' ? { tool: e.tool } : {};
        office.addActivity(key, { id: `${key}#${e.id}`, at: e.at, ...e.desc, ...tool }, true);
      }
    }
    const waiting = isWaiting(state);
    if (waiting) {
      if (!track.waiting) office.setStatus(key, 'waiting', tr('responder no Antigravity'));
    } else {
      office.setStatus(key, state.status);
    }
    track.waiting = waiting;
    office.applyTranscript(key, {
      title: state.title,
      tasks: [],
      stats: { toolCalls: state.toolCalls, tokensIn: state.tokensIn, tokensOut: state.tokensOut, subagents: 0 },
      model: state.model,
      firstAt: state.firstAt,
      lastAt: state.lastAt,
    });
    return key;
  }

  sources(): SourceInfo[] {
    return this.accs.map((acc) => ({ label: acc.id, provider: 'antigravity', path: acc.dir, sessions: acc.open, ok: true }));
  }

  transcriptPathOf(): undefined {
    // O transcript do Antigravity não é o do Claude Code: o terminal dele não sabe ler. A atividade já está no personagem.
    return undefined;
  }
}
