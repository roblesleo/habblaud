// Leitura dos arquivos do Antigravity a partir de exemplos montados à mão (no formato que a CLI `agy` grava). Um
// teste que quebrar aqui depois de uma atualização do Antigravity aponta a mudança de formato.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../../test/fixtures';
import {
  applyStep,
  describeAntigravityTool,
  emptyState,
  isWaiting,
  listPresence,
  parseCliLog,
  parseStep,
  pathFromUri,
  promptText,
  readLastConversations,
  recentCliLogs,
  splitWorkspaceDirs,
  type Step,
} from './read';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function step(v: Record<string, unknown>): Step {
  const s = parseStep(JSON.stringify(v));
  if (!s) throw new Error('passo não reconhecido');
  return s;
}

const USER = {
  step_index: 0,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  status: 'DONE',
  created_at: '2026-12-16T11:16:21Z',
  content: '<USER_REQUEST>\nrode os testes\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-16T08:16:21-03:00.\n</ADDITIONAL_METADATA>',
};

function planner(index: number, tools: Array<{ name: string; args: Record<string, unknown> }> = [], extra: Record<string, unknown> = {}) {
  return {
    step_index: index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-16T11:16:22Z',
    model: 'gemini-teste',
    input_tokens: 100,
    cache_read_tokens: 40,
    output_tokens: 10,
    ...(tools.length ? { tool_calls: tools } : {}),
    ...extra,
  };
}

function result(index: number, status = 'DONE') {
  return { step_index: index, source: 'MODEL', type: 'GENERIC', status, created_at: '2026-12-16T11:16:23Z', content: 'Created At: ...' };
}

describe('Antigravity: passos do transcript', () => {
  it('pedido: só o miolo de <USER_REQUEST>, sem os metadados', () => {
    expect(step(USER).prompt).toBe('rode os testes');
    expect(promptText('<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA> faça   isto')).toBe('faça isto');
  });

  it('resposta do modelo: modelo, tokens (entrada + cache lido) e ferramentas', () => {
    const s = step(planner(1, [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/work/app' } }]));
    expect(s).toMatchObject({ type: 'PLANNER_RESPONSE', model: 'gemini-teste', tokensIn: 140, tokensOut: 10 });
    expect(s.tools).toEqual([{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/work/app' } }]);
  });

  it('linha rasgada ou sem tipo é ignorada', () => {
    expect(parseStep('{"step_index":')).toBeUndefined();
    expect(parseStep('{"step_index":1}')).toBeUndefined();
    expect(parseStep('')).toBeUndefined();
  });

  it('a pasta de trabalho vem de qualquer ferramenta com Cwd (run_workflow), também como texto JSON com aspas', () => {
    const st = emptyState();
    applyStep(st, step(USER), 0);
    applyStep(st, step(planner(1, [{ name: 'run_command', args: { CommandLine: 'ls' } }])), 0);
    expect(st.cwdHint).toBeUndefined();
    const ev = applyStep(st, step(planner(2, [{ name: 'run_workflow', args: { Cwd: '"/work/app"', Description: '"Auditar o repositório"' } }])), 0);
    expect(st.cwdHint).toBe('/work/app');
    expect(ev[0]).toMatchObject({ type: 'tool', tool: 'run_workflow' });
    expect(ev[0].desc.text).toContain('Auditar o repositório');
    applyStep(st, step(planner(3, [{ name: 'run_command', args: { CommandLine: 'ls', Cwd: 'relativa' } }])), 0);
    expect(st.cwdHint).toBe('/work/app');
  });

  it('um turno: pedido, ferramenta em andamento, resultado, resposta final', () => {
    const st = emptyState();
    const ev1 = applyStep(st, step(USER), 0);
    expect(st.status).toBe('working');
    expect(st.title).toBe('rode os testes');
    expect(ev1[0]).toMatchObject({ type: 'prompt' });

    const ev2 = applyStep(st, step(planner(1, [{ name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/work/app' } }, { name: 'read_file', args: { Path: '/work/app/a.ts' } }])), 0);
    expect(ev2.map((e) => e.type)).toEqual(['tool', 'tool']);
    expect(st.pending.map((p) => p.name)).toEqual(['run_command', 'read_file']);
    expect(st.cwdHint).toBe('/work/app');
    expect(st.toolCalls).toBe(2);

    applyStep(st, step(result(2)), 0);
    expect(st.pending.map((p) => p.name)).toEqual(['read_file']);
    applyStep(st, step(result(3, 'RUNNING')), 0);
    expect(st.pending).toEqual([]);
    expect(st.status).toBe('working');

    applyStep(st, step(planner(4)), 0);
    expect(st.status).toBe('idle');
    expect(st.tokensIn).toBe(280);
    expect(st.tokensOut).toBe(20);
    expect(st.model).toBe('gemini-teste');
  });

  it('erro do modelo ou ERROR_MESSAGE encerram o turno', () => {
    const st = emptyState();
    applyStep(st, step(USER), 0);
    applyStep(st, step(planner(1, [], { status: 'ERROR' })), 0);
    expect(st.status).toBe('idle');
    applyStep(st, step(USER), 0);
    applyStep(st, step({ step_index: 2, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE' }), 0);
    expect(st.status).toBe('idle');
  });

  it('pergunta pendente = esperando você', () => {
    const st = emptyState();
    applyStep(st, step(USER), 0);
    applyStep(st, step(planner(1, [{ name: 'ask_question', args: { questions: [] } }])), 0);
    expect(isWaiting(st)).toBe(true);
    applyStep(st, step(result(2)), 0);
    expect(isWaiting(st)).toBe(false);
  });

  it('mensagens do sistema não mexem no turno', () => {
    const st = emptyState();
    applyStep(st, step(USER), 0);
    applyStep(st, step(planner(1)), 0);
    applyStep(st, step({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' }), 0);
    applyStep(st, step({ step_index: 3, source: 'SYSTEM_SDK', type: 'EPHEMERAL_MESSAGE', status: 'DONE' }), 0);
    expect(st.status).toBe('idle');
  });
});

describe('Antigravity: ferramentas viram atividades', () => {
  it('as conhecidas usam as descrições do Claude Code', () => {
    expect(describeAntigravityTool({ name: 'run_command', args: { CommandLine: 'npm test' } }).text).toBe('Rodando testes');
    expect(describeAntigravityTool({ name: 'read_file', args: { Path: '/w/app/main.ts' } }).text).toBe('Lendo main.ts');
    expect(describeAntigravityTool({ name: 'view_file', args: { AbsolutePath: '/w/app/main.ts' } }).text).toBe('Lendo main.ts');
    expect(describeAntigravityTool({ name: 'edit_file', args: { Path: '/w/app/main.ts' } }).text).toBe('Editando main.ts');
    expect(describeAntigravityTool({ name: 'replace_file_content', args: { TargetFile: '/w/a.ts' } }).text).toBe('Editando a.ts');
    expect(describeAntigravityTool({ name: 'write_to_file', args: { TargetFile: '/w/b.ts' } }).text).toBe('Escrevendo b.ts');
    expect(describeAntigravityTool({ name: 'search_web', args: { query: 'vitest' } }).kind).toBe('web');
    expect(describeAntigravityTool({ name: 'invoke_subagent', args: { Role: 'revisor', Prompt: 'revise' } }).kind).toBe('delegate');
    expect(describeAntigravityTool({ name: 'ask_question', args: {} }).kind).toBe('ask');
  });

  it('argumento gravado como texto JSON (com as aspas dentro) perde as aspas', () => {
    expect(describeAntigravityTool({ name: 'read_file', args: { Path: '"/w/app/um.txt"' } }).text).toBe('Lendo um.txt');
    expect(describeAntigravityTool({ name: 'run_command', args: { CommandLine: '"npm test"' } }).text).toBe('Rodando testes');
    const st = emptyState();
    applyStep(st, step(planner(1, [{ name: 'run_command', args: { CommandLine: 'ls', Cwd: '"/work/app"' } }])), 0);
    expect(st.cwdHint).toBe('/work/app');
  });

  it('a desconhecida usa o resumo da própria chamada, mascarando segredos', () => {
    const d = describeAntigravityTool({ name: 'nova_ferramenta', args: { toolSummary: 'usando token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' } });
    expect(d.kind).toBe('other');
    expect(d.text).not.toContain('abcdefghijklmnop');
    expect(describeAntigravityTool({ name: 'nova_ferramenta', args: {} }).text).toBe('Usando nova_ferramenta');
  });
});

describe('Antigravity: em que pasta a conversa abriu', () => {
  it('file:// vira caminho (Unix e Windows)', () => {
    expect(pathFromUri('file:///home/ana/proj')).toBe('/home/ana/proj');
    expect(pathFromUri('file:///d%3A/Projetos/App')).toBe('d:/Projetos/App');
    expect(pathFromUri('/home/ana/proj')).toBe('/home/ana/proj');
    expect(pathFromUri('relativo')).toBeUndefined();
  });

  it('cache/last_conversations.json: pasta -> última conversa', () => {
    const tmp = tempDir('habblaud-agy-');
    cleanups.push(tmp.cleanup);
    mkdirSync(join(tmp.dir, 'cache'));
    writeFileSync(join(tmp.dir, 'cache', 'last_conversations.json'), JSON.stringify({ '/work/app': ID, '/work/outro': 'nao-e-uuid' }));
    expect([...readLastConversations(tmp.dir)]).toEqual([[ID, '/work/app']]);
    writeFileSync(join(tmp.dir, 'cache', 'last_conversations.json'), '{');
    expect(readLastConversations(tmp.dir).size).toBe(0);
  });

  it('log da CLI: a pasta do processo vale para as conversas abertas nele', () => {
    const log = [
      'I1215 23:05:45.978321 1 server.go:349] Creating CLI server backend: product=antigravity workspaceDirs=[/work/app /work/app]',
      `I1215 23:05:47.892497 1 server.go:1456] Created conversation ${ID} (backend=BACKEND_TYPE_UNSPECIFIED)`,
      'I1215 23:06:00.000000 1 server.go:349] Creating CLI server backend: product=antigravity workspaceDirs=[/work/com espaço]',
      `I1215 23:06:01.000000 1 session.go:221] Print mode: conversation=${ID2}, sending message`,
    ].join('\n');
    const map = parseCliLog(log);
    expect(map.get(ID)).toBe('/work/app');
    expect(map.get(ID2)).toBe('/work/com espaço');
    expect(splitWorkspaceDirs('/a/b /c d/e C:\\x')).toEqual(['/a/b', '/c d/e', 'C:\\x']);
    expect(parseCliLog(`Created conversation ${ID}`).size).toBe(0);
  });

  it('logs recentes e travas de presença: só nomes no formato esperado', () => {
    const tmp = tempDir('habblaud-agy-');
    cleanups.push(tmp.cleanup);
    mkdirSync(join(tmp.dir, 'log'));
    mkdirSync(join(tmp.dir, 'presence'));
    writeFileSync(join(tmp.dir, 'log', 'cli-20261216_081620.log'), 'x');
    writeFileSync(join(tmp.dir, 'log', 'cli-velho.log'), 'x');
    writeFileSync(join(tmp.dir, 'log', 'outro.txt'), 'x');
    utimesSync(join(tmp.dir, 'log', 'cli-velho.log'), 1, 1);
    expect(recentCliLogs(tmp.dir, 10_000).map((l) => l.path.split(/[\\/]/).pop())).toEqual(['cli-20261216_081620.log']);
    writeFileSync(join(tmp.dir, 'presence', `${ID}.lock`), '');
    writeFileSync(join(tmp.dir, 'presence', '..lock'), '');
    writeFileSync(join(tmp.dir, 'presence', 'x.txt'), '');
    expect(listPresence(tmp.dir)).toEqual([ID]);
  });
});
