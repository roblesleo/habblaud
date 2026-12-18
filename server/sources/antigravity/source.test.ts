// Fonte do Antigravity contra uma pasta falsa: conversa aberta (trava segurada), turno, tokens, pasta do projeto pelos
// arquivos, pergunta pendente, saída, sondagem sem trava visível e a convivência com os agentes externos (ganchos).
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInfo } from '../../../shared/types';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { tempDir } from '../../test/fixtures';
import type { LockProber, LockState } from '../codex/locks';
import { ExternalSource } from '../external/source';
import { AntigravitySource, GONE_MS, RECENT_MS } from './source';

setQuiet(true);

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const SECRET = 'segredo-habblaud-teste-nao-ler';
const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function line(v: unknown): string {
  return `${JSON.stringify(v)}\n`;
}

const user = (text: string, i = 0) =>
  line({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-16T11:00:00Z', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const planner = (i: number, tools: Array<{ name: string; args: Record<string, unknown> }> = []) =>
  line({
    step_index: i,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-16T11:00:01Z',
    model: 'gemini-teste',
    input_tokens: 100,
    cache_read_tokens: 50,
    output_tokens: 20,
    ...(tools.length ? { tool_calls: tools } : {}),
  });
const result = (i: number) => line({ step_index: i, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-16T11:00:02Z', content: 'ok' });

function harness(opts: { mode?: LockProber['mode']; external?: boolean } = {}) {
  const tmp = tempDir('habblaud-agy-');
  cleanups.push(tmp.cleanup);
  const dir = join(tmp.dir, '.gemini', 'antigravity-cli');
  mkdirSync(join(dir, 'presence'), { recursive: true });
  mkdirSync(join(dir, 'brain'), { recursive: true });
  mkdirSync(join(dir, 'cache'), { recursive: true });
  writeFileSync(join(dir, 'antigravity-oauth-token'), SECRET);
  writeFileSync(join(dir, 'settings.json'), `{"token":"${SECRET}"}`);
  const held = new Set<string>();
  const clock = { t: Date.parse('2026-12-16T12:00:00Z') };
  const mode = opts.mode ?? 'proc';
  const prober: LockProber = {
    mode,
    probe: (p: string): LockState => {
      if (mode === 'exists') return 'unknown';
      const id = p.split(/[\\/]/).pop()?.replace(/\.lock$/, '') ?? '';
      return held.has(id) ? 'held' : 'free';
    },
  };
  const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => undefined });
  const office = new Office({
    names: new NameStore(null),
    version: 'teste',
    startedAt: clock.t,
    now: () => clock.t,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
  });
  const claimed: string[] = [];
  let source: AntigravitySource | undefined;
  const external = opts.external
    ? new ExternalSource({ accounts, office, now: () => clock.t, sweep: false, claimed: (s) => source?.claims(s) ?? false })
    : undefined;
  source = new AntigravitySource({
    accounts,
    office,
    dirs: [dir],
    home: tmp.dir,
    env: {},
    now: () => clock.t,
    lockProber: prober,
    pollMs: 60_000,
    usageDir: join(tmp.dir, 'usage'),
    onClaim: (id) => {
      claimed.push(id);
      external?.release(id);
    },
  });
  const snap = () => office.commit().snapshot;
  const agents = (): AgentInfo[] => snap().agents;
  const conversation = (id: string, transcript: string) => {
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), transcript);
    writeFileSync(join(dir, 'presence', `${id}.lock`), '');
    return join(logs, 'transcript.jsonl');
  };
  const lastConversations = (map: Record<string, string>) => writeFileSync(join(dir, 'cache', 'last_conversations.json'), JSON.stringify(map));
  return { tmp, dir, held, clock, source, external, claimed, accounts, agents, snap, conversation, lastConversations };
}

describe('fonte do Antigravity', () => {
  it('conversa aberta vira personagem na sala do projeto; o turno e os tokens seguem o transcript', () => {
    const h = harness();
    const path = h.conversation(ID, user('rode os testes') + planner(1, [{ name: 'run_command', args: { CommandLine: 'npm test' } }]));
    h.lastConversations({ '/work/app': ID });
    h.held.add(ID);
    h.source.poll();
    const a = h.agents()[0];
    expect(a).toMatchObject({
      id: `antigravity-cli:${ID}`,
      provider: 'antigravity',
      kind: 'main',
      roomId: '/work/app',
      status: 'working',
      title: 'rode os testes',
      model: 'gemini-teste',
      role: 'Agente principal (Antigravity)',
    });
    expect(a?.activity?.text).toBe('Rodando testes');
    expect(a?.stats).toMatchObject({ tokensIn: 150, tokensOut: 20, toolCalls: 1 });
    expect(h.source.sources()).toEqual([{ label: 'antigravity-cli', provider: 'antigravity', path: h.dir, sessions: 1, ok: true }]);
    expect(h.accounts.allEntries().find((e) => e.detected.provider === 'antigravity')?.detected.name).toBe('Antigravity CLI');
    expect(JSON.stringify(h.snap())).not.toContain(SECRET);

    // Um ciclo sem linha nova não muda nada.
    h.source.poll();
    expect(h.agents()[0]?.status).toBe('working');
    appendFileSync(path, result(2) + planner(3));
    h.source.poll();
    expect(h.agents()[0]?.status).toBe('idle');
    expect(h.agents()[0]?.stats).toMatchObject({ tokensIn: 300, tokensOut: 40 });

    appendFileSync(path, user('agora o lint', 4) + planner(5, [{ name: 'read_file', args: { Path: '/work/app/eslint.config.js' } }]));
    h.source.poll();
    expect(h.agents()[0]?.status).toBe('working');
    expect(h.agents()[0]?.activity?.text).toBe('Lendo eslint.config.js');

    // Trava solta: fica a graça e depois sai.
    h.held.delete(ID);
    h.source.poll();
    expect(h.agents()[0]?.status).toBe('working');
    h.clock.t += GONE_MS;
    h.source.poll();
    expect(h.agents()[0]?.status).toBe('offline');
  });

  it('os passos gravados junto com a saída (trava solta no mesmo ciclo) ainda entram', () => {
    const h = harness();
    const path = h.conversation(ID, user('rode os testes'));
    h.lastConversations({ '/work/app': ID });
    h.held.add(ID);
    h.source.poll();
    expect(h.agents()[0]?.stats).toMatchObject({ tokensIn: 0 });
    appendFileSync(path, planner(1, [{ name: 'run_command', args: { CommandLine: 'npm test' } }]) + result(2) + planner(3));
    h.held.delete(ID);
    h.source.poll();
    expect(h.agents()[0]).toMatchObject({ status: 'idle', model: 'gemini-teste' });
    expect(h.agents()[0]?.stats).toMatchObject({ tokensIn: 300, tokensOut: 40, toolCalls: 1 });
  });

  it('trava solta (conversa já fechada) não entra', () => {
    const h = harness();
    h.conversation(ID, user('oi') + planner(1));
    h.source.poll();
    expect(h.agents()).toEqual([]);
  });

  it('sem a pasta no cache, vale o log da CLI; sem log, o Cwd de um comando; sem nada, a pasta pessoal', () => {
    const h = harness();
    h.conversation(ID, user('a') + planner(1));
    h.conversation(ID2, user('b') + planner(1, [{ name: 'run_command', args: { CommandLine: 'ls', Cwd: '/work/pelo-comando' } }]));
    const third = '22222222-3333-4444-8555-666666666666';
    h.conversation(third, user('c') + planner(1));
    mkdirSync(join(h.dir, 'log'));
    writeFileSync(
      join(h.dir, 'log', 'cli-20261216_110000.log'),
      `I1216 server.go:349] Creating CLI server backend: product=antigravity workspaceDirs=[/work/pelo-log]\nI1216 server.go:1456] Created conversation ${ID} (backend=X)\n`,
    );
    for (const id of [ID, ID2, third]) h.held.add(id);
    h.source.poll();
    const room = (id: string) => h.agents().find((a) => a.sessionId === id)?.roomId;
    expect(room(ID)).toBe('/work/pelo-log');
    expect(room(ID2)).toBe('/work/pelo-comando');
    expect(room(third)).toBe(h.tmp.dir);
    // A pasta aparece no cache depois: o personagem muda de sala.
    h.lastConversations({ '/work/certa': third });
    h.source.poll();
    expect(room(third)).toBe('/work/certa');
  });

  it('pergunta pendente levanta a mão', () => {
    const h = harness();
    h.conversation(ID, user('decida') + planner(1, [{ name: 'ask_question', args: { questions: [] } }]));
    h.lastConversations({ '/work/app': ID });
    h.held.add(ID);
    h.source.poll();
    expect(h.agents()[0]).toMatchObject({ status: 'waiting', waitingFor: 'responder no Antigravity' });
  });

  it('sem como ver a trava, vale o transcript modificado há pouco', () => {
    const h = harness({ mode: 'exists' });
    const recent = h.conversation(ID, user('a') + planner(1));
    const old = h.conversation(ID2, user('b') + planner(1));
    const now = h.clock.t / 1000;
    utimesSync(recent, now - 60, now - 60);
    utimesSync(old, now - (RECENT_MS / 1000) * 2, now - (RECENT_MS / 1000) * 2);
    h.source.poll();
    expect(h.agents().map((a) => a.sessionId)).toEqual([ID]);
  });

  it('o agente externo da mesma conversa (ganchos) sai, e os eventos seguintes dele são ignorados', () => {
    const h = harness({ external: true });
    const ext = h.external!;
    expect(ext.applyEvent({ tool: 'antigravity', toolLabel: 'Antigravity', session: ID, event: 'start', cwd: '/work/app' })).toEqual({ ok: true });
    expect(h.agents().map((a) => a.provider)).toEqual(['external']);
    h.conversation(ID, user('oi') + planner(1));
    h.lastConversations({ '/work/app': ID });
    h.held.add(ID);
    h.source.poll();
    expect(h.claimed).toEqual([ID]);
    const present = () => h.agents().filter((a) => a.status !== 'offline' && a.status !== 'done');
    expect(present().map((a) => a.provider)).toEqual(['antigravity']);
    expect(ext.applyEvent({ tool: 'antigravity', session: ID, event: 'prompt', text: 'mais', cwd: '/work/app' })).toEqual({ ok: true });
    expect(present().map((a) => a.provider)).toEqual(['antigravity']);
    // Outra conversa (que a fonte não mostra) continua entrando pelos ganchos.
    ext.applyEvent({ tool: 'antigravity', session: ID2, event: 'start', cwd: '/work/b' });
    expect(present().map((a) => a.provider).sort()).toEqual(['antigravity', 'external']);
  });

  it('sem pasta do Antigravity a fonte não inventa conta', () => {
    const tmp = tempDir('habblaud-agy-vazio-');
    cleanups.push(tmp.cleanup);
    const accounts = new AccountsService({ dirs: [], home: tmp.dir, env: {}, onChange: () => undefined });
    const office = new Office({
      names: new NameStore(null),
      version: 'teste',
      startedAt: 0,
      now: () => 0,
      accounts: (s) => accounts.list(s),
      sources: () => [],
      accountName: (id) => accounts.find(id)?.detected.name,
    });
    const source = new AntigravitySource({ accounts, office, home: tmp.dir, env: {}, now: () => 0 });
    source.poll();
    expect(source.sources()).toEqual([]);
    expect(accounts.allEntries().filter((a) => a.detected.provider === 'antigravity')).toEqual([]);
  });
});

describe('cota do agy usage', () => {
  it('o arquivo da conta vira o uso dela; sem o arquivo, a conta volta a ficar sem dados', () => {
    const h = harness();
    const file = join(h.tmp.dir, 'usage', 'antigravity', 'antigravity-cli.json');
    h.source.poll();
    expect(h.accounts.usage.view('antigravity-cli', h.clock.t).status).toBe('disabled');

    mkdirSync(join(h.tmp.dir, 'usage', 'antigravity'), { recursive: true });
    const out = { command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-16T14:00:00Z' }] }] } } };
    writeFileSync(file, JSON.stringify(out));
    utimesSync(file, h.clock.t / 1000, h.clock.t / 1000);
    h.clock.t += 5_000;
    h.source.poll();
    const view = h.accounts.usage.view('antigravity-cli', h.clock.t);
    expect(view.status).toBe('ok');
    expect(view.usage).toMatchObject({ source: 'antigravity', fiveHour: { utilization: 25 } });

    rmSync(file);
    h.clock.t += 5_000;
    h.source.poll();
    expect(h.accounts.usage.view('antigravity-cli', h.clock.t).status).toBe('disabled');
  });
});
