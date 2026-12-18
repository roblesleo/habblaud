// Leitura dos arquivos que o Google Antigravity grava numa pasta de dados (`~/.gemini/antigravity-cli`, a da CLI
// `agy`, ou `~/.gemini/antigravity`, a do app 2.0). Só estes, e só os campos usados pelo escritório:
//   presence/<conversa>.lock                          travado (flock) enquanto a conversa está aberta
//   brain/<conversa>/.system_generated/logs/transcript.jsonl
//                                                     um passo por linha: pedido, resposta do modelo (modelo, tokens
//                                                     e ferramentas chamadas), resultado de cada ferramenta
//   cache/last_conversations.json                     pasta do projeto -> última conversa aberta nela (só a CLI)
//   log/cli-*.log                                     o log de cada processo da CLI: as linhas "workspaceDirs=[...]"
//                                                     e "conversation <id>" dizem em que pasta a conversa abriu
// Não abre o token de login, `settings.json`, os bancos SQLite (`conversation_summaries.db`, `conversations/`), os
// `.pb`/`.pbtxt` nem `transcript_full.jsonl`. O formato não é uma API estável: o que não for reconhecido é ignorado
// (a conversa continua no escritório, só com menos detalhe), e os testes usam transcripts de exemplo para pegar
// mudanças.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ActivityDescription } from '../../../shared/activity';
import { basename, describeCommand, describePrompt, describeTool, maskSecrets, truncate } from '../../../shared/activity';
import { tr } from '../../../shared/i18n';

/** Id de conversa: um UUID (é também nome de pasta e de arquivo, então nada de barra nem `..`). */
export const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** JSON pequeno acima disto não é o formato esperado. */
const JSON_MAX = 1_048_576;
/** Log da CLI acima disto não é lido (o de um `agy remote-control serve` de dias pode crescer muito). */
export const LOG_MAX = 8 * 1_048_576;

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && !v.includes('\0') ? v.trim() : undefined;
}

function int(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/** Caminho do transcript de uma conversa (id já validado por quem chama). */
export function transcriptPath(dir: string, conversationId: string): string {
  return join(dir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

/** Travas de presença da pasta: os ids das conversas que já foram abertas (a trava sobra depois de fechar). */
export function listPresence(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(join(dir, 'presence'));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.lock')) continue;
    const id = name.slice(0, -'.lock'.length);
    if (CONVERSATION_ID_RE.test(id)) out.push(id);
  }
  return out;
}

export function presencePath(dir: string, conversationId: string): string {
  return join(dir, 'presence', `${conversationId}.lock`);
}

/** Data de modificação de um arquivo (ms), ou undefined se não existe. */
export function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** `file:///home/x` ou `file:///d%3A/x` -> caminho; um caminho absoluto já vem como está. */
export function pathFromUri(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  if (!s.startsWith('file://')) return s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') ? s : undefined;
  let path: string;
  try {
    path = decodeURIComponent(s.slice('file://'.length));
  } catch {
    return undefined;
  }
  // file:///C:/x -> C:/x
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
}

/**
 * `cache/last_conversations.json`: { "<pasta do projeto>": "<id da última conversa>" }. Devolve id -> pasta. Arquivo
 * ausente, rasgado ou fora do formato = mapa vazio.
 */
export function readLastConversations(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(join(dir, 'cache', 'last_conversations.json'), 'utf8');
  } catch {
    return out;
  }
  if (raw.length > JSON_MAX) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return out;
  }
  const o = rec(parsed);
  if (!o) return out;
  for (const [key, value] of Object.entries(o)) {
    const id = str(value);
    const cwd = pathFromUri(key);
    if (id && cwd && CONVERSATION_ID_RE.test(id)) out.set(id.toLowerCase(), cwd);
  }
  return out;
}

const WORKSPACE_RE = /workspaceDirs=\[([^\]\n]*)\]/g;
const CONVERSATION_RE = /onversation[ =:]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** "[/a/b /c d/e]" -> ["/a/b", "/c d/e"]: separa antes de um espaço seguido de "/" ou de "X:\". */
export function splitWorkspaceDirs(list: string): string[] {
  return list
    .split(/ (?=\/|[A-Za-z]:[\\/])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Pastas de projeto por conversa num log da CLI. Cada processo grava um log: a linha "workspaceDirs=[...]" diz a
 * pasta do processo (a primeira da lista), e cada "conversation <id>" depois dela é uma conversa aberta nele.
 */
export function parseCliLog(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const marks: Array<{ at: number; cwd: string }> = [];
  for (const m of text.matchAll(WORKSPACE_RE)) {
    const first = splitWorkspaceDirs(m[1])[0];
    if (first) marks.push({ at: m.index ?? 0, cwd: first });
  }
  if (!marks.length) return out;
  for (const m of text.matchAll(CONVERSATION_RE)) {
    const at = m.index ?? 0;
    let cwd: string | undefined;
    for (const mark of marks) if (mark.at <= at) cwd = mark.cwd;
    const id = m[1].toLowerCase();
    if (cwd && !out.has(id)) out.set(id, cwd);
  }
  return out;
}

/**
 * Logs da CLI (`log/cli-*.log`) modificados desde `since`, do mais novo para o mais velho, no máximo `limit`.
 */
export function recentCliLogs(dir: string, since: number, limit = 20): Array<{ path: string; mtime: number; size: number }> {
  const logDir = join(dir, 'log');
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; mtime: number; size: number }> = [];
  for (const name of names) {
    if (!/^cli-[\w.-]+\.log$/.test(name)) continue;
    const path = join(logDir, name);
    try {
      const st = statSync(path);
      if (st.isFile() && st.mtimeMs >= since) out.push({ path, mtime: st.mtimeMs, size: st.size });
    } catch {
      // sumiu entre o readdir e o stat
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

/** Lê um log da CLI inteiro, se couber em LOG_MAX. */
export function readCliLog(path: string, size: number): Map<string, string> {
  if (size > LOG_MAX) return new Map();
  try {
    return parseCliLog(readFileSync(path, 'utf8'));
  } catch {
    return new Map();
  }
}

// ------------------------------------------------------------------ transcript

/** Um passo do transcript, só com o que o escritório usa. */
export interface Step {
  index: number;
  type: string;
  status: string;
  source: string;
  at?: number;
  /** USER_INPUT: o pedido, sem as marcas que o Antigravity acrescenta. */
  prompt?: string;
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  tools?: ToolCall[];
}

export interface ToolCall {
  name: string;
  args: Rec;
}

/** O pedido de um USER_INPUT: o miolo de <USER_REQUEST>, senão o texto sem os blocos de metadados. */
export function promptText(content: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  if (m) return m[1].trim();
  return content
    .replace(/<([A-Z_]+)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Uma linha de transcript.jsonl -> passo. Linha rasgada ou sem tipo = undefined. */
export function parseStep(line: string): Step | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
  const o = rec(parsed);
  const type = str(o?.type);
  if (!o || !type) return undefined;
  const step: Step = {
    index: int(o.step_index) ?? -1,
    type,
    status: str(o.status) ?? '',
    source: str(o.source) ?? '',
  };
  const at = typeof o.created_at === 'string' ? Date.parse(o.created_at) : NaN;
  if (Number.isFinite(at)) step.at = at;
  if (type === 'USER_INPUT') {
    const content = typeof o.content === 'string' ? o.content : '';
    step.prompt = promptText(content);
  }
  if (type === 'PLANNER_RESPONSE') {
    const model = str(o.model);
    if (model) step.model = model.slice(0, 80);
    const input = int(o.input_tokens);
    const cached = int(o.cache_read_tokens);
    const output = int(o.output_tokens);
    if (input !== undefined || cached !== undefined) step.tokensIn = (input ?? 0) + (cached ?? 0);
    if (output !== undefined) step.tokensOut = output;
    if (Array.isArray(o.tool_calls)) {
      const tools: ToolCall[] = [];
      for (const raw of o.tool_calls) {
        const call = rec(raw);
        const name = str(call?.name);
        if (name) tools.push({ name: name.slice(0, 80), args: rec(call?.args) ?? {} });
      }
      step.tools = tools;
    }
  }
  return step;
}

/** Ferramentas cuja chamada pendente quer dizer "esperando você". */
const ASK_TOOLS = new Set(['ask_question', 'ask_user', 'request_user_input']);

export function isAskTool(name: string): boolean {
  return ASK_TOOLS.has(name);
}

/**
 * Um argumento de ferramenta como texto. O Antigravity às vezes grava o valor como texto JSON (`"\"/a/b.ts\""`, com as
 * aspas dentro): essa camada sai.
 */
export function arg(args: Rec, ...keys: string[]): string | undefined {
  for (const k of keys) {
    let v = str(args[k]);
    if (v && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const inner: unknown = JSON.parse(v);
        if (typeof inner === 'string') v = str(inner);
      } catch {
        // não era JSON: fica como veio
      }
    }
    if (v) return v;
  }
  return undefined;
}

/** Uma ferramenta do Antigravity -> a atividade do escritório (as do Claude Code quando há equivalente). */
export function describeAntigravityTool(call: ToolCall): ActivityDescription {
  const a = call.args;
  const summary = arg(a, 'toolSummary');
  switch (call.name) {
    case 'run_command':
      return describeCommand(arg(a, 'CommandLine', 'Command') ?? '', summary);
    case 'read_file':
    case 'view_file':
    case 'view_file_outline':
    case 'view_code_item':
      return describeTool('Read', { file_path: arg(a, 'Path', 'AbsolutePath', 'File') });
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return describeTool('Edit', { file_path: arg(a, 'Path', 'TargetFile') });
    case 'write_file':
    case 'write_to_file':
      return describeTool('Write', { file_path: arg(a, 'Path', 'TargetFile') });
    case 'list_dir':
      return describeTool('LS', { path: arg(a, 'DirectoryPath', 'Path') });
    case 'grep_search':
      return describeTool('Grep', { pattern: arg(a, 'Query', 'Pattern', 'query') });
    case 'find_by_name':
      return describeTool('Glob', { pattern: arg(a, 'Pattern', 'Query') });
    case 'search_web':
      return describeTool('WebSearch', { query: arg(a, 'query', 'Query') });
    case 'read_url_content':
      return describeTool('WebFetch', { url: arg(a, 'Url', 'url') });
    case 'run_workflow':
      return describeTool('Task', { description: arg(a, 'Description') });
    case 'invoke_subagent':
      return describeTool('Task', { description: arg(a, 'Role'), subagent_type: arg(a, 'TypeName'), prompt: arg(a, 'Prompt') });
    case 'send_message':
      return describeTool('SendMessage', { to: arg(a, 'Recipient'), message: arg(a, 'Message') });
    case 'update_steps':
    case 'manage_task':
    case 'update_focus':
      return { kind: 'plan', icon: '🗒️', text: tr('Atualizando o plano') };
    case 'generate_image': {
      const name = arg(a, 'ImageName');
      return { kind: 'other', icon: '🎨', text: name ? tr('Gerando a imagem {0}', [truncate(basename(name), 40)]) : tr('Gerando uma imagem') };
    }
    case 'webview_browser':
      return { kind: 'web', icon: '🌐', text: tr('Usando o navegador') };
    case 'schedule':
      return { kind: 'other', icon: '⏰', text: tr('Agendando uma tarefa') };
    default:
      if (isAskTool(call.name)) return { kind: 'ask', icon: '❓', text: tr('Fazendo uma pergunta a você') };
      return { kind: 'other', icon: '🔧', text: summary ? truncate(maskSecrets(summary), 80) : tr('Usando {0}', [call.name]) };
  }
}

/** Passos que são o resultado de uma ferramenta (o GENERIC, e os tipos dedicados de versões antigas). */
const RESULT_TYPES = new Set(['GENERIC', 'RUN_COMMAND', 'VIEW_FILE', 'LIST_DIRECTORY', 'CODE_ACTION', 'GENERATE_IMAGE', 'GREP_SEARCH', 'FIND', 'SEARCH_WEB', 'READ_URL_CONTENT']);

export interface PendingTool {
  id: string;
  name: string;
  at: number;
  desc: ActivityDescription;
}

/** O que muda no escritório por causa de um passo novo. */
export type StepEvent =
  | { type: 'prompt'; id: string; at: number; desc: ActivityDescription }
  | { type: 'tool'; id: string; at: number; desc: ActivityDescription; tool: string };

/** Estado de uma conversa, montado passo a passo (o transcript só cresce). */
export interface ConversationState {
  /** working = pedido em andamento; idle = o modelo respondeu sem chamar ferramenta (fim do turno) ou deu erro. */
  status: 'working' | 'idle';
  /** Ferramentas chamadas e ainda sem resultado, na ordem (o resultado de cada uma vem num passo próprio). */
  pending: PendingTool[];
  tokensIn: number;
  tokensOut: number;
  toolCalls: number;
  model?: string;
  /** O primeiro pedido: o título da conversa (o Antigravity guarda o título no SQLite, que não é lido). */
  title?: string;
  /** Pasta do último `run_command` com `Cwd` (o recurso quando nenhum arquivo diz a pasta). */
  cwdHint?: string;
  firstAt?: number;
  lastAt?: number;
  /** A atividade atual (a última aberta), para o boot. */
  current?: { id: string; at: number; desc: ActivityDescription };
}

export function emptyState(): ConversationState {
  return { status: 'idle', pending: [], tokensIn: 0, tokensOut: 0, toolCalls: 0 };
}

/** Esperando você: há uma pergunta pendente. */
export function isWaiting(state: ConversationState): boolean {
  return state.status === 'working' && state.pending.some((p) => isAskTool(p.name));
}

/**
 * Aplica um passo ao estado. Devolve o que entra na lista de atividades (o pedido novo e cada ferramenta chamada).
 * `fallbackAt` vale quando o passo não traz data.
 */
export function applyStep(state: ConversationState, step: Step, fallbackAt: number): StepEvent[] {
  const at = step.at ?? fallbackAt;
  state.firstAt ??= at;
  state.lastAt = Math.max(state.lastAt ?? 0, at);
  const events: StepEvent[] = [];
  if (step.type === 'USER_INPUT') {
    state.status = 'working';
    state.pending = [];
    const text = step.prompt ? maskSecrets(step.prompt) : '';
    if (text && !state.title) state.title = truncate(text.replace(/\s+/g, ' '), 120);
    const desc = describePrompt(text || '…');
    const id = `step:${step.index}`;
    state.current = { id, at, desc };
    events.push({ type: 'prompt', id, at, desc });
    return events;
  }
  if (step.type === 'PLANNER_RESPONSE') {
    if (step.model) state.model = step.model;
    state.tokensIn += step.tokensIn ?? 0;
    state.tokensOut += step.tokensOut ?? 0;
    const tools = step.tools ?? [];
    if (step.status === 'ERROR' || (!tools.length && step.status === 'DONE')) {
      state.status = 'idle';
      state.pending = [];
      return events;
    }
    state.status = 'working';
    tools.forEach((call, i) => {
      const cwd = arg(call.args, 'Cwd');
      // Pasta de trabalho de qualquer ferramenta que a informe (run_command, run_workflow...).
      if (cwd?.startsWith('/')) state.cwdHint = cwd;
      const id = `step:${step.index}:${i}`;
      const desc = describeAntigravityTool(call);
      state.pending.push({ id, name: call.name, at, desc });
      state.toolCalls++;
      state.current = { id, at, desc };
      events.push({ type: 'tool', id, at, desc, tool: call.name });
    });
    return events;
  }
  if (RESULT_TYPES.has(step.type) && step.source === 'MODEL') {
    // O resultado da ferramenta mais antiga ainda pendente; depois dele o modelo volta a responder.
    state.pending.shift();
    if (state.status !== 'idle') state.status = 'working';
    return events;
  }
  if (step.type === 'ERROR_MESSAGE') {
    state.status = 'idle';
    state.pending = [];
  }
  return events;
}
