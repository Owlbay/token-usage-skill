#!/usr/bin/env node
/**
 * 本地 AI 编码工具 Token 用量统计（单文件、零依赖、离线）。
 *
 * 扫描 Claude Code / Codex / opencode / ZCode / pi / omp 的本地会话记录，按
 * 工具 × 会话 × 模型 × 小时聚合 Token，按内置价格表折算人民币，生成单文件 HTML 看板。
 * 只用 Node 内置模块；Node ≥ 22.18 可直接运行 .ts（更早的 22.x 加 --experimental-strip-types）。
 *
 *   node token-usage.ts --open                  全部历史，生成看板并打开
 *   node token-usage.ts --no-html --days 7      最近 7 天，只在终端打印汇总
 *   node token-usage.ts --help                  全部参数
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { resolveReport } from './lib/report.mjs';
import {sourceReference,writeSourcePages} from './lib/sources.mjs';
import {errorExcerpt, buildDiagnostics, diagnosticView, diagnosticPrompt} from './lib/diagnostics.mjs';
import { VERSION, digest, atomicJson, QUALITY, lines, nestedCalls, snapshotHash, redactPayload, fileManifest, canonicalProject, taskGroups, compareSnapshots } from './lib/runtime.mjs';
const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const OUT_DIR = process.env.TOKEN_USAGE_HOME || path.join(HOME, '.token-usage');

const TOOLS = ['claude', 'codex', 'opencode', 'zcode', 'pi', 'omp', 'qoder', 'workbuddy', 'kimi', 'openclaw', 'hermes'] as const;
type Tool = (typeof TOOLS)[number];
const TOOL_LABEL: Record<Tool, string> = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', zcode: 'ZCode', pi: 'pi', omp: 'omp',
  qoder: 'Qoder', workbuddy: 'WorkBuddy', kimi: 'Kimi Code', openclaw: 'OpenClaw', hermes: 'Hermes',
};
/** 本地日志不记录 Token 的工具：仍统计调用次数、会话、工具与命令 */
const ACTIVITY_ONLY = new Set<Tool>(['qoder']);

// ================================================================ 价格（离线内置）
//
// 单价：美元 / 百万 Token，[输入, 输出, 缓存读, 缓存写]；缓存读 / 写缺省时按输入价计。
// 来源：models.dev 官方厂商渠道（不含聚合平台转售价），采集于 PRICE_DATE。
// 汇率 USD_CNY 为同日汇率，可用 --rate 覆盖；单价可在 ~/.token-usage/pricing.json 中覆盖：
//   { "usd_cny": 7.2, "models": { "my-model": [1, 4, 0.1] } }
const PRICE_DATE = '2026-09-24';
const USD_CNY = 6.7227;
type Price = [number, number, (number | null)?, (number | null)?];
const PRICES: Record<string, Price> = {
  // Claude（anthropic）
  'claude-fable-5': [10, 50, 1, 12.5], 'claude-fable-5-1': [10, 50, 0.25, 12.5],
  'claude-haiku-4-5': [1, 5, 0.1, 1.25], 'claude-haiku-4-5-20251001': [1, 5, 0.1, 1.25],
  'claude-opus-4-5': [5, 25, 0.5, 6.25], 'claude-opus-4-5-20251101': [5, 25, 0.5, 6.25],
  'claude-opus-4-6': [5, 25, 0.5, 6.25], 'claude-opus-4-7': [5, 25, 0.5, 6.25],
  'claude-opus-4-8': [5, 25, 0.5, 6.25], 'claude-opus-5': [5, 25, 0.5, 6.25], 'claude-opus-5-5': [4, 20, 0.2, 5],
  'claude-sonnet-4-5': [3, 15, 0.3, 3.75], 'claude-sonnet-4-5-20250929': [3, 15, 0.3, 3.75],
  'claude-sonnet-4-6': [3, 15, 0.3, 3.75], 'claude-sonnet-5': [2, 10, 0.2, 2.5],
  // OpenAI / Codex（openai）
  'gpt-3.5-turbo': [0.5, 1.5, 0], 'gpt-4': [30, 60], 'gpt-4-turbo': [10, 30], 'gpt-4.1': [2, 8, 0.5],
  'gpt-4.1-mini': [0.4, 1.6, 0.1], 'gpt-4.1-nano': [0.1, 0.4, 0.025], 'gpt-4o': [2.5, 10, 1.25],
  'gpt-4o-2024-05-13': [5, 15], 'gpt-4o-2024-08-06': [2.5, 10, 1.25], 'gpt-4o-2024-11-20': [2.5, 10, 1.25],
  'gpt-4o-mini': [0.15, 0.6, 0.075], 'gpt-5': [1.25, 10, 0.125], 'gpt-5-mini': [0.25, 2, 0.025],
  'gpt-5-nano': [0.05, 0.4, 0.005], 'gpt-5-pro': [15, 120], 'gpt-5.1': [1.25, 10, 0.125],
  'gpt-5.2': [1.75, 14, 0.175], 'gpt-5.2-chat-latest': [1.75, 14, 0.175], 'gpt-5.2-pro': [21, 168],
  'gpt-5.3-chat-latest': [1.75, 14, 0.175], 'gpt-5.3-codex': [1.75, 14, 0.175],
  'gpt-5.3-codex-spark': [1.75, 14, 0.175], 'gpt-5.4': [2.5, 15, 0.25], 'gpt-5.4-mini': [0.75, 4.5, 0.075],
  'gpt-5.4-nano': [0.2, 1.25, 0.02], 'gpt-5.4-pro': [30, 180], 'gpt-5.5': [5, 30, 0.5], 'gpt-5.5-pro': [30, 180],
  'gpt-5.6': [4, 20, 0.4, 5], 'gpt-5.6-luna': [0.2, 1.2, 0.02, 0.25], 'gpt-5.6-sol': [4, 20, 0.4, 5],
  'gpt-5.6-terra': [2, 12, 0.2, 2.5], 'gpt-6-astra': [10, 50, 1, 12.5], 'gpt-6-luna': [0.1, 0.5, 0.01, 0.125],
  'gpt-6-sol': [2, 10, 0.2, 2.5], 'o1': [15, 60, 7.5], 'o1-pro': [150, 600], 'o3': [2, 8, 0.5],
  'o3-mini': [1.1, 4.4, 0.55], 'o3-pro': [20, 80], 'o4-mini': [1.1, 4.4, 0.275],
  // DeepSeek（deepseek）
  'deepseek-flash': [0.15, 0.6, 0.003], 'deepseek-v4-flash': [0.15, 0.6, 0.003],
  'deepseek-v4-flash-vision-exp': [0.15, 0.6, 0.003], 'deepseek-v4-pro': [0.435, 0.87, 0.003625],
  // 智谱 GLM（zhipuai）
  'glm-4.5': [0.6, 2.2, 0.11, 0], 'glm-4.5-air': [0.2, 1.1, 0.03, 0], 'glm-4.5-flash': [0, 0, 0, 0],
  'glm-4.5v': [0.6, 1.8], 'glm-4.6': [0.6, 2.2, 0.11, 0], 'glm-4.6v': [0.3, 0.9], 'glm-4.6v-flash': [0, 0, 0, 0],
  'glm-4.7': [0.6, 2.2, 0.11, 0], 'glm-4.7-flash': [0, 0, 0, 0], 'glm-4.7-flashx': [0.07, 0.4, 0.01, 0],
  'glm-5': [1, 3.2, 0.2, 0], 'glm-5.1': [1.4, 4.4, 0.26, 0], 'glm-5.2': [1.4, 4.4, 0.26, 0],
  'glm-5.3': [1.4, 4.4, 0.26, 0], 'glm-5.3-flash': [0.15, 0.5, 0.03, 0], 'glm-5.3-flashx': [0.37, 1.25, 0.075, 0],
  'glm-5v-turbo': [5, 22, 1.2, 0],
  // Kimi（moonshotai）
  'kimi-k2.6': [0.95, 4, 0.16], 'kimi-k2.7-code': [0.95, 4, 0.19], 'kimi-k2.7-code-highspeed': [1.9, 8, 0.38],
  'kimi-k3': [3, 15, 0.3],
  // MiniMax（minimax）
  'minimax-m2': [0.3, 1.2], 'minimax-m2.1': [0.3, 1.2, 0.03, 0.375], 'minimax-m2.5': [0.3, 1.2, 0.03, 0.375],
  'minimax-m2.5-highspeed': [0.6, 2.4, 0.06, 0.375], 'minimax-m2.7': [0.3, 1.2, 0.06, 0.375],
  'minimax-m2.7-highspeed': [0.6, 2.4, 0.06, 0.375], 'minimax-m3': [0.3, 1.2, 0.06],
  // 小米 MiMo（xiaomi）
  'mimo-v2-flash': [0.14, 0.28, 0.0028], 'mimo-v2-omni': [0.14, 0.28, 0.0028], 'mimo-v2-pro': [0.435, 0.87, 0.0036],
  'mimo-v2.5': [0.14, 0.28, 0.0028], 'mimo-v2.5-pro': [0.435, 0.87, 0.0036],
  'mimo-v2.5-pro-ultraspeed': [1.305, 2.61, 0.0108], 'mimo-v2.6-flash': [0.14, 0.28, 0.0028],
  'mimo-v2.6-pro': [0.435, 0.87, 0.0036], 'mimo-v2.6-pro-ultraspeed': [4.35, 8.7, 0.036],
};
// 精确 / 前缀都匹配不到时，按系列兜底（顺序匹配）
const PRICE_RULES: [RegExp, Price, string][] = [
  [/fable|mythos/i, [10, 50, 1, 12.5], 'Claude Fable 系列'],
  [/opus/i, [5, 25, 0.5, 6.25], 'Claude Opus 系列'],
  [/sonnet/i, [3, 15, 0.3, 3.75], 'Claude Sonnet 系列'],
  [/haiku/i, [1, 5, 0.1, 1.25], 'Claude Haiku 系列'],
  [/codex|gpt/i, [1.25, 10, 0.125], '未收录的 OpenAI / Codex 模型按 gpt-5.1 估'],
  [/deepseek/i, [0.15, 0.6, 0.003], 'DeepSeek 按 v4-flash 估'],
  [/glm.*flash/i, [0.15, 0.5, 0.03], 'GLM Flash 系列'],
  [/glm/i, [1.4, 4.4, 0.26], 'GLM 按 glm-5.3 估'],
  [/kimi|moonshot/i, [0.95, 4, 0.16], 'Kimi 按 k2.6 估'],
  [/minimax/i, [0.3, 1.2, 0.06], 'MiniMax 按 M3 估'],
  [/mimo/i, [0.435, 0.87, 0.0036], 'MiMo 按 v2.5-pro 估'],
];

class Pricing {
  rate: number;
  table: Record<string, Price>;
  ids: string[];
  cache = new Map<string, Price | null>();
  matches = new Map<string, any>();

  constructor(overrideFile: string | null, rateArg: number | null) {
    this.table = { ...PRICES };
    let fileRate: number | null = null;
    for (const f of [path.join(OUT_DIR, 'pricing.json'), overrideFile]) {
      if (!f || !fs.existsSync(f)) continue;
      try {
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        for (const [k, v] of Object.entries(d.models || {})) if (Array.isArray(v) && v.length>=2 && v.length<=4 && v.every((n,i)=>i>=2&&n==null||typeof n==='number'&&Number.isFinite(n)&&n>=0)) this.table[k.toLowerCase()] = v as Price;
        if (Number.isFinite(d.usd_cny) && d.usd_cny>0) fileRate = d.usd_cny;
      } catch (e) {
        warn(`定价文件 ${f} 解析失败: ${(e as Error).message}`);
      }
    }
    if(rateArg!=null&&(!Number.isFinite(rateArg)||rateArg<=0)) throw new Error('汇率必须为正数');
    this.rate = rateArg || fileRate || USD_CNY;
    this.ids = Object.keys(this.table).sort((a, b) => b.length - a.length);
  }

  static candidates(model: string): string[] {
    let k = model.toLowerCase().trim().split('/').pop()!.split('@')[0].split(':')[0];
    k = k.replace(/^(agentplan|cc|za|devpilot)[_-]/, '');
    const out = [model.toLowerCase().trim(), k, k.replace(/-\d{8}$/, ''), k.replace(/(?<=\d)-(?=\d)/g, '.')];
    for (const c of [...out]) for (const suf of ['-code', '-latest', '-preview', '-free']) if (c.endsWith(suf)) out.push(c.slice(0, -suf.length));
    return [...new Set(out.filter(Boolean))];
  }

  lookup(model: string): Price | null {
    if (this.cache.has(model)) return this.cache.get(model)!;
    let hit: Price | null = null; let method='unknown', matched='';
    if (/[-:]free$/i.test(model)) {hit = [0, 0, 0, 0];method='free';}
    const cands = Pricing.candidates(model);
    if (!hit) for (const c of cands) if (this.table[c]) { hit = this.table[c];matched=c;method=c===model.toLowerCase().trim()?'exact':'normalized';break; }
    if (!hit) {
      for (const c of cands) {
        const id = this.ids.find((i) => c.startsWith(i + '-') || c.startsWith(i + '.'));
        if (id) { hit = this.table[id];matched=id;method='prefix';break; }
      }
    }
    if (!hit) {hit = PRICE_RULES.find(([rx]) => rx.test(model))?.[1] ?? null;if(hit)method='family';}
    this.matches.set(model,{method,matched:matched||null,price:hit,priceDate:PRICE_DATE});
    this.cache.set(model, hit);
    return hit;
  }

  /** 人民币；未定价返回 null */
  costCny(model: string, inp: number, out: number, cr: number, cw: number): number | null {
    const p = this.lookup(model);
    if (!p) return null;
    const [i, o, r, w] = p;
    return (inp * i + out * o + cr * (r ?? i) + cw * (w ?? i)) / 1e6 * this.rate;
  }
}

// ================================================================ 工具函数

function warn(msg: string) { process.stderr.write(`[warn] ${msg}\n`); }

function splitEnv(name: string): string[] {
  const v = process.env[name];
  if (!v) return [];
  return v.split(IS_WIN ? /[,;]/ : /[,:]/).map((s) => s.trim()).filter(Boolean).map(expandHome);
}

function expandHome(p: string) { return p.startsWith('~') ? path.join(HOME, p.slice(1)) : p; }

function existing(paths: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p0 of paths) {
    if (!p0) continue;
    const p = expandHome(p0);
    if (!fs.existsSync(p)) continue;
    let key = p;
    try { key = fs.realpathSync(p); } catch { /* 保持原路径 */ }
    if (IS_WIN) key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function dataHomes(): string[] {
  const h: string[] = [];
  if (process.env.XDG_DATA_HOME) h.push(process.env.XDG_DATA_HOME);
  h.push(path.join(HOME, '.local', 'share'));
  for (const e of ['LOCALAPPDATA', 'APPDATA']) if (process.env[e]) h.push(process.env[e]!);
  h.push(path.join(HOME, 'Library', 'Application Support'));
  return h;
}

function toMs(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Math.trunc(v > 1e12 ? v : v * 1000);
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return toMs(Number(s));
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function textOf(content: unknown): string | null {
  let t = '';
  if (typeof content === 'string') t = content;
  else if (Array.isArray(content)) {
    t = content.filter((b) => b && typeof b === 'object' && (b.type === 'text' || b.type === 'input_text'))
      .map((b) => String(b.text ?? '')).join(' ');
  } else return null;
  t = t.trim();
  if (!t || t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('#')) return null;
  return t.replace(/\s+/g, ' ').slice(0, 90);
}

/** mcp__服务__工具 → "服务::工具" */
function mcpName(name: string): string | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5), parts = rest.split('__').filter(Boolean);
  const server = parts.shift() || 'unknown';
  return server + '::' + parts.join('.').replace(/^_+/, '');
}

/** 参数里读取的 SKILL.md 所在目录名，即 skill 名 */
function skillReads(args: unknown): string[] {
  const s = typeof args === 'string' ? args : JSON.stringify(args ?? '');
  if (!s.includes('SKILL.md')) return [];
  const obj: any = typeof args === 'object' ? args : null;
  const command = obj?.cmd ?? obj?.command ?? s;
  const file = obj?.file_path ?? obj?.filePath ?? obj?.path;
  if (!file && !/(?:^|[\s;|&"'])\b(?:cat|head|tail|sed|less|more|Get-Content)\s/.test(String(command))) return [];
  const out = new Set<string>();
  for (const m of s.matchAll(/([A-Za-z0-9_.@:+-]+)(?:\\\\|\\|\/)+SKILL\.md/g)) out.add(m[1]);
  return [...out];
}

function textBlocks(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n');
  return '';
}

const TRIVIAL_CMDS = new Set(['cd', 'export', 'set', 'source', '.', 'pushd', 'popd', 'unset', 'ulimit', 'pwd', 'true', ':', 'clear']);
const CMD_WRAPPERS = new Set(['sudo', 'time', 'env', 'nohup', 'command', 'exec', 'caffeinate', 'noglob']);
// shell 控制结构：前缀关键字去掉后继续看后面的命令；整段是结构语句的直接跳过
const SH_PREFIX = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '(']);
const SH_SKIP = new Set(['for', 'case', 'done', 'fi', 'esac', 'function', 'select', '}', ')', 'in']);
/** 退出码 1 属于正常结果的命令：grep/rg 无匹配、diff 有差异、test 为假 */
const BENIGN_EXIT1 = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'diff', 'cmp', 'test', '[', '[[']);
function isFailure(name: string, code: number) { return code !== 0 && !(code === 1 && BENIGN_EXIT1.has(name.split(' ')[0])); }
// 这些程序再带上子命令统计，例如 git status、mvn test、npm run
const SUBCMD_PROGS = new Set(('git npm pnpm yarn bun npx pnpx bunx docker docker-compose podman kubectl helm gh glab mvn mvnw gradle '
  + 'gradlew cargo go uv uvx pip pip3 poetry brew make just dotnet deno conda rustup systemctl launchctl xcodebuild swift '
  + 'claude codex opencode openclaw mise').split(' '));
const OPT_WITH_ARG = new Set(['-C', '-c', '-f', '-pl', '-P', '-s', '-w', '-F', '--prefix', '--dir', '--cwd', '--filter', '--file', '--project']);

/** 从一条 shell 命令里提取"程序 [子命令]"，跳过 cd / export / 环境变量等前置部分 */
function commandName(cmd: unknown): string | null {
  let s: string;
  if (Array.isArray(cmd)) {
    const a = cmd.map(String);
    s = a.length >= 3 && /(^|\/)(ba|z|fi|da)?sh$/.test(a[0]) && /^-\w*c$/.test(a[1]) ? a[2] : a.join(' ');
  } else s = String(cmd ?? '');
  s = s.replace(/\\\r?\n/g, ' ').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').trim();  // 合并反斜杠续行
  if (!s) return null;
  let trivial: string | null = null;
  for (const seg of s.split(/\s*(?:&&|\|\||;|\||\n)\s*/)) {
    const toks = seg.trim().replace(/^[({]\s*/, '').split(/\s+/).filter(Boolean);
    while (toks.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0]) || CMD_WRAPPERS.has(toks[0]) || SH_PREFIX.has(toks[0]))) toks.shift();
    if (toks.length && SH_SKIP.has(toks[0])) continue;
    if (toks[0] === 'timeout') { toks.shift(); if (toks.length && /^\d/.test(toks[0])) toks.shift(); }
    if (!toks.length) continue;
    const prog = toks[0].replace(/^['"]+|['"]+$/g, '').split(/[\\/]/).pop()!.toLowerCase();
    if (!prog || prog.startsWith('-') || !/^[\w.+\[-]+$/.test(prog)) continue;
    if (TRIVIAL_CMDS.has(prog)) { trivial = trivial || prog; continue; }
    if ((prog === 'python' || prog === 'python3') && toks.includes('-m')) {
      const m = toks[toks.indexOf('-m') + 1];
      if (m) return prog + ' -m ' + m;
    }
    if (SUBCMD_PROGS.has(prog)) {
      for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (OPT_WITH_ARG.has(t)) { i++; continue; }
        if (t.startsWith('-')) continue;
        if (/^[a-z][\w:.@/-]*$/i.test(t) && t.length <= 40) return prog + ' ' + t;
        break;
      }
    }
    return prog;
  }
  return trivial;
}

// Claude Code 内置斜杠命令，不算 Skill
const CLAUDE_BUILTIN_CMDS = new Set(('add-dir agents bashes bug clear compact config context cost doctor effort exit export fast feedback '
  + 'help hooks ide init install-github-app keybindings login logout mcp memory migrate-installer model output-style permissions '
  + 'plugin plugins pr-comments privacy-settings release-notes resume rewind sandbox skills status statusline terminal-setup '
  + 'theme todos upgrade usage vim loop remote-control files tasks').split(' '));

let logOrigin:any=null, logRaw='';
function currentSource(){return logOrigin?{...logOrigin,recordHash:digest(logRaw)}:null;}
function* readLines(file: string): Iterable<string> {
  const previous=logOrigin,previousRaw=logRaw;let n=0;
  try{for(const line of lines(file)){logOrigin={file,line:++n};logRaw=line;yield line;}}
  finally{logOrigin=previous;logRaw=previousRaw;}
}

function parse(line: string): any {
  try { return JSON.parse(line); } catch { if (/^\s*\{/.test(line) && /"(timestamp|type|sessionId)"/.test(line)) QUALITY.malformedLines++; return null; }
}

function walk(dir: string, ext: string, out: string[] = []): string[] {
  let ents: fs.Dirent[];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (e.isFile() && e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

function pad2(n: number) { return String(n).padStart(2, '0'); }
function dayKey(d: Date) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }

// ---------------------------------------------------------------- SQLite（node:sqlite，退回 sqlite3 命令行）

let sqliteMod: any;
async function loadSqlite(): Promise<any> {
  if (sqliteMod !== undefined) return sqliteMod;
  const orig = process.emitWarning;
  (process as any).emitWarning = () => {};  // 屏蔽 node:sqlite 的实验特性提示
  try { sqliteMod = await import('node:sqlite'); } catch { sqliteMod = null; } finally { process.emitWarning = orig; }
  return sqliteMod;
}

/** 复制到临时目录后查询，避免锁住正在运行的工具；每条 SQL 失败时返回 null。 */
async function queryDb(file: string, sqls: string[]): Promise<(any[] | null)[]> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-usage-'));
  const copy = path.join(tmp, path.basename(file));
  try {
    // Copy a stable file set first, then let SQLite validate/recover the isolated WAL.
    // Live sources are never opened for writes. Retry if any file changes during copy.
    const stamp=()=>['','-wal','-shm'].map(suf=>{try{const s=fs.statSync(file+suf,{bigint:true});return [s.size.toString(),s.mtimeNs.toString(),s.ino.toString()];}catch{return null;}});
    let stable=false;
    for(let attempt=0;attempt<3&&!stable;attempt++){
      const before=JSON.stringify(stamp());
      for(const suf of ['','-wal','-shm']) {if(fs.existsSync(file+suf))fs.copyFileSync(file+suf,copy+suf);else fs.rmSync(copy+suf,{force:true});}
      stable=before===JSON.stringify(stamp());
    }
    if(!stable)throw new Error('数据库正在变化，未获得稳定快照；稍后重试');
    const mod = await loadSqlite();
    if (mod?.DatabaseSync) {
      const db = new mod.DatabaseSync(copy);
      try {
        if(db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')throw new Error('SQLite 快照完整性检查未通过');
        return sqls.map((q) => { try { return db.prepare(q).all(); } catch { return null; } });
      } finally { db.close(); }
    }
    if(execFileSync('sqlite3',[copy,'PRAGMA quick_check'],{encoding:'utf8',timeout:5000}).trim()!=='ok')throw new Error('SQLite 快照完整性检查未通过');
    return sqls.map((q) => {
      try {
        const out = execFileSync('sqlite3', ['-json', copy, q], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
        return out.trim() ? JSON.parse(out) : [];
      } catch { return null; }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ================================================================ 聚合器

interface Source { paths: string[]; files: number; calls: number; toolCalls: number; errors: string[] }
interface RowAgg { tool: Tool; sid: string; model: string; day: string; hour: number; v: number[] }
/** kind：0 普通工具 / 1 MCP / 2 Skill；via（仅 Skill）：0 模型调用 / 1 用户命令 / 2 读取 SKILL.md */
interface CallAgg { tool: Tool; sid: string; kind: number; name: string; via: number; day: string; hour: number; n: number; err: number; known: number }
const KIND_TOOL = 0, KIND_MCP = 1, KIND_SKILL = 2;
/** 命令执行：code 为退出码；未知退出码时成功记 0、失败记 -1 */
interface CmdAgg { tool: Tool; sid: string; name: string; day: string; hour: number; code: number; n: number }
const VIA_MODEL = 0, VIA_USER = 1, VIA_READ = 2;

/** 编辑类工具：Claude / Qoder 的 Edit、Write、MultiEdit，Codex 的 apply_patch，opencode / pi / Kimi / Hermes 的 edit、write、patch 等 */
const EDIT_TOOL_RE = /^(edit|multiedit|multi_edit|write|notebookedit|apply_patch|patch|str_replace\w*|create_file|write_file|edit_file|replace_in_file|insert)$/i;
/** 代码文件扩展名；文档、表格、图片、纯数据（md / txt / csv / xlsx / json 等）不算 */
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|java|kt|kts|scala|groovy|go|rs|py|rb|php|cs|c|cc|cpp|cxx|h|hpp|m|mm|swift|dart|lua|sql|sh|bash|zsh|ps1|html|css|scss|less|gradle|proto|tf|ex|exs|erl|clj|r|jl|sol)$/i;
function editedPaths(args: unknown): string[] {
  const a: any = typeof args === 'string' ? (parse(args) ?? args) : args;
  if (typeof a === 'string') return [...a.matchAll(/\*\*\* (?:Update|Add) File: ([^\n]+)/g)].map((m) => m[1].trim());  // apply_patch 补丁文本
  if (!a || typeof a !== 'object') return [];
  const one = a.file_path ?? a.filePath ?? a.path ?? a.notebook_path ?? a.target_file ?? a.file;
  const out: string[] = typeof one === 'string' ? [one] : [];
  for (const e of Array.isArray(a.edits) ? a.edits : []) if (typeof e?.file_path === 'string') out.push(e.file_path);
  if (typeof a.input === 'string' || typeof a.patch === 'string') out.push(...editedPaths(a.input ?? a.patch));
  return out;
}

class Collector {
  since: number | null;
  until: number | null;
  sessions = new Map<string, { tool: Tool; sid: string; project: string; start: number; end: number }>();
  rows = new Map<string, RowAgg>();
  calls = new Map<string, CallAgg>();
  cmds = new Map<string, CmdAgg>();
  titles = new Map<string, string>();
  sessionMeta = new Map<string, any>();
  errorEvidence = new Map<string, any>();
  evidence(tool:Tool,sid:string,kind:string,target:string,ts:number|null,code:number|null,raw:unknown,origin:any=currentSource()){
    if(!this.inRange(ts))return;this.evidenceDone(tool,sid,kind,target,ts,code,errorExcerpt(raw),sourceReference(origin));
  }
  /** 已脱敏摘要与来源引用的报错证据（worker 线程预先计算） */
  evidenceDone(tool:Tool,sid:string,kind:string,target:string,ts:number|null,code:number|null,excerpt:string,source:any){
    if(!this.inRange(ts))return;if(!excerpt&&!source)return;
    const key=[tool,sid,kind,target,code,excerpt,source?.label].join("\0");
    if(this.errorEvidence.size<5000)this.errorEvidence.set(key,{tool,sid,kind,target,at:ts,code,excerpt,source});
  }
  /** 每个会话编辑过的文件：[代码文件次数, 其他文件次数]，用来判断是否涉及项目代码 */
  edits = new Map<string, [number, number]>();
  sources = {} as Record<Tool, Source>;

  constructor(since: number | null, until: number | null) {
    this.since = since;
    this.until = until;
    for (const t of TOOLS) this.sources[t] = { paths: [], files: 0, calls: 0, toolCalls: 0, errors: [] };
  }

  inRange(ts: number | null): ts is number {
    return !!ts && (this.since === null || ts >= this.since) && (this.until === null || ts < this.until);
  }

  touch(tool: Tool, sid: string, project: unknown, ts: number) {
    const proj = typeof project === 'string' ? project : '';
    const sk = tool + '\0' + sid;
    const s = this.sessions.get(sk);
    if (!s) this.sessions.set(sk, { tool, sid, project: proj, start: ts, end: ts });
    else {
      // 会话所属项目取时间上最早一条记录的 cwd，与文件遍历顺序无关（子代理日志可能先被读到）
      if (proj && (ts < s.start || !s.project)) s.project = proj;
      s.start = Math.min(s.start, ts); s.end = Math.max(s.end, ts);
    }
  }

  /** 记录一次工具调用。MCP 的 name 为 "服务::工具"。 */
  call(tool: Tool, sid0: unknown, project: unknown, ts: number | null, kind: number, name: unknown, via = VIA_MODEL, failed: boolean | null = false) {
    if (!this.inRange(ts) || !name) return;
    const sid = String(sid0 || 'unknown');
    this.touch(tool, sid, project, ts);
    const d = new Date(ts);
    const day = dayKey(d), hour = d.getHours();
    const nm = String(name);
    const k = [tool, sid, kind, nm, via, day, hour].join('\0');
    let a = this.calls.get(k);
    if (!a) this.calls.set(k, a = { tool, sid, kind, name: nm, via, day, hour, n: 0, err: 0, known: 0 });
    a.n++;
    if (failed !== null) a.known++;
    if (failed) a.err++;
    this.sources[tool].toolCalls++;
  }

  /** 记录一次 shell 命令执行 */
  cmd(tool: Tool, sid0: unknown, project: unknown, ts: number | null, command: unknown, code: number) {
    if (!this.inRange(ts)) return;
    const name = commandName(command);
    if (!name) return;
    const sid = String(sid0 || 'unknown');
    this.touch(tool, sid, project, ts);
    const d = new Date(ts);
    const day = dayKey(d), hour = d.getHours();
    const k = [tool, sid, name, day, hour, code].join('\0');
    let a = this.cmds.get(k);
    if (!a) this.cmds.set(k, a = { tool, sid, name, day, hour, code, n: 0 });
    a.n++;
  }

  /** 记录一次文件编辑（Edit / Write / apply_patch 等），按扩展名区分代码文件和文档、表格等其他文件 */
  edit(tool: Tool, sid0: unknown, ts: number | null, name: unknown, args: unknown) {
    if (!this.inRange(ts) || !EDIT_TOOL_RE.test(String(name || ''))) return;
    this.editPaths(tool, sid0, ts, editedPaths(args));
  }

  editPaths(tool: Tool, sid0: unknown, ts: number | null, paths: string[]) {
    if (!this.inRange(ts) || !paths.length) return;
    const k = tool + '\0' + String(sid0 || 'unknown');
    let v = this.edits.get(k); if (!v) this.edits.set(k, v = [0, 0]);
    for (const p of paths) v[CODE_EXT.test(p) ? 0 : 1]++;
  }

  fileRecent(f: string): boolean {
    if (this.since === null) return true;
    try { return fs.statSync(f).mtimeMs >= this.since - 86400000; } catch { return false; }
  }

  title(tool: Tool, sid: string, title: unknown, force = false) {
    if (!title || typeof title !== 'string') return;
    const k = tool + '\0' + sid;
    if (force || !this.titles.has(k)) this.titles.set(k, title);
  }

  add(tool: Tool, sid0: unknown, project: unknown, model0: unknown, ts: number | null,
    inp0: unknown, out0: unknown, cr0: unknown, cw0: unknown, reas0: unknown = 0, cost0: unknown = null) {
    if (!this.inRange(ts)) return;
    const inp = num(inp0), out = num(out0), cr = num(cr0), cw = num(cw0), reas = num(reas0);
    if (inp + out + cr + cw === 0 && !ACTIVITY_ONLY.has(tool)) return;
    const sid = String(sid0 || 'unknown');
    const model = (model0 ? String(model0).trim() : '') || 'unknown';
    this.touch(tool, sid, project, ts);
    const d = new Date(ts);
    const day = dayKey(d), hour = d.getHours();
    const rk = [tool, sid, model, day, hour].join('\0');
    let r = this.rows.get(rk);
    if (!r) this.rows.set(rk, r = { tool, sid, model, day, hour, v: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
    const cost = cost0 == null ? null : Number(cost0);
    const reported = cost !== null && Number.isFinite(cost) && cost >= 0;
    const v = r.v;
    v[0] += 1; v[1] += inp; v[2] += out; v[3] += cr; v[4] += cw; v[5] += reas; v[6] += reported ? cost! : 0;
    if (reported) v[11] += inp + out + cr + cw;
    else { v[7] += inp; v[8] += out; v[9] += cr; v[10] += cw; }
    if (reported) v[12]++;
    this.sources[tool].calls++;
  }
}

// ================================================================ Claude Code

function collectClaude(c: Collector, extra: string[]) {
  // 除默认目录外，也收录 ~/.claude-work 这类多账号配置目录（CLAUDE_CONFIG_DIR 指向的副本）
  let alt: string[] = [];
  try { alt = fs.readdirSync(HOME).filter((n) => /^\.claude-[\w.-]+$/.test(n)).map((n) => path.join(HOME, n, 'projects')); } catch { /* 忽略 */ }
  collectClaudeLike(c, 'claude', existing([
    ...splitEnv('CLAUDE_CONFIG_DIR').map((p) => path.join(p, 'projects')),
    path.join(HOME, '.claude', 'projects'), path.join(HOME, '.config', 'claude', 'projects'), ...alt, ...extra,
  ]));
}

// ================================================================ Qoder（日志格式与 Claude Code 相同，但本地不记录 Token，模型统一记为 smodel）

function collectQoder(c: Collector, extra: string[]) {
  collectClaudeLike(c, 'qoder', existing([...splitEnv('QODER_HOME').map((p) => path.join(p, 'projects')), path.join(HOME, '.qoder', 'projects'), ...extra]));
}

function collectClaudeLike(c: Collector, tool: Tool, roots: string[]) {
  c.sources[tool].paths = roots;
  // 流式写入和续聊会产生重复行：按 message.id + requestId 去重，保留输出最大的一条
  const best = new Map<string, [string, string, string, number | null, unknown, number, unknown, unknown]>();
  const custom = new Set<string>();  // 用户手动命名优先于 AI 生成标题
  // 工具调用按 tool_use.id 去重；失败状态来自对应 tool_result 的 is_error
  const uses = new Map<string, [string, string, number | null, number, string, number]>();
  const failed = new Set<string>();
  const exitCodes = new Map<string, number>();
  const bash = new Map<string, [string, string, number | null, string]>();
  const cmds = new Set<string>();
  for (const root of roots) {
    for (const f of walk(root, '.jsonl')) {
      if (!c.fileRecent(f)) continue;
      c.sources[tool].files++;
      let titled = false;
      for (const line of readLines(f)) {
        const hasCmd = line.includes('<command-name>');
        if (!(line.includes('"assistant"') || line.includes('"custom-title"') || line.includes('"ai-title"') || hasCmd
          || line.includes('"is_error":true') || (!titled && line.includes('"user"')))) continue;
        const o = parse(line);
        if (!o) continue;
        const sid = o.sessionId;
        if (o.type === 'assistant') {
          const m = o.message || {};
          if (m.model === '<synthetic>') continue;
          for (const b of Array.isArray(m.content) ? m.content : []) {
            if (b?.type !== 'tool_use' || !b.id || uses.has(b.id)) continue;
            const name = String(b.name || '');
            const ts = toMs(o.timestamp);
            const mcp = mcpName(name);
            if ((name === 'Bash' || name === 'PowerShell') && b.input?.command) bash.set(b.id, [sid, o.cwd || '', ts, String(b.input.command)]);
            c.edit(tool, sid, ts, name, b.input);
            if (mcp) uses.set(b.id, [sid, o.cwd || '', ts, KIND_MCP, mcp, VIA_MODEL]);
            else if (name === 'Skill' && b.input?.skill) uses.set(b.id, [sid, o.cwd || '', ts, KIND_SKILL, String(b.input.skill), VIA_MODEL]);
            else uses.set(b.id, [sid, o.cwd || '', ts, KIND_TOOL, name, VIA_MODEL]);
          }
          // Qoder 的 transcript 不带 usage：仍按一次模型调用计数
          const u = m.usage && typeof m.usage === 'object' ? m.usage : ACTIVITY_ONLY.has(tool) ? {} : null;
          if (!u) continue;
          const key = m.id ? `${m.id}:${o.requestId}` : `${f}:${o.uuid}`;
          const out = num(u.output_tokens);
          const prev = best.get(key);
          if (prev && prev[5] >= out) continue;
          best.set(key, [sid || path.basename(f, '.jsonl'), o.cwd || '', tool === 'qoder' && (!m.model || m.model === 'smodel') ? 'qoder-auto' : m.model, toMs(o.timestamp),
            u.input_tokens, out, u.cache_read_input_tokens, u.cache_creation_input_tokens]);
        } else if (o.type === 'custom-title' && sid) {
          c.title(tool, sid, o.customTitle, true); custom.add(sid);
        } else if (o.type === 'ai-title' && sid) {
          if (!custom.has(sid)) c.title(tool, sid, o.aiTitle, true);
        } else if (o.type === 'user') {
          const content = o.message?.content;
          if (Array.isArray(content)) for (const b of content) {
            if (b?.type !== 'tool_result' || !b.is_error || !b.tool_use_id) continue;
            failed.add(b.tool_use_id);
            const info=uses.get(b.tool_use_id), shell=bash.get(b.tool_use_id), raw=textBlocks(b.content);
            const ec=/Exit code:?\s*(-?\d+)/i.exec(raw);const code=ec?Number(ec[1]):-1;
            if(info&&(info[3]===KIND_MCP||info[3]===KIND_SKILL))c.evidence(tool,String(info[0]),info[3]===KIND_MCP?'mcp':'skill',info[4],info[2],null,raw);
            if(shell)c.evidence(tool,String(shell[0]),'command',commandName(shell[3])||'unknown',shell[2],code,raw);
            const m = /^\s*Exit code (-?\d+)/.exec(textBlocks(b.content));
            if (m) exitCodes.set(b.tool_use_id, Number(m[1]));
          }
          if (hasCmd && o.uuid && !cmds.has(o.uuid)) {
            // 用户输入的斜杠命令：非内置命令即视为调用 Skill
            const mm = /<command-name>\/?([^<\s]+)<\/command-name>/.exec(line);
            if (mm && !CLAUDE_BUILTIN_CMDS.has(mm[1])) {
              cmds.add(o.uuid);
              c.call(tool, sid, o.cwd, toMs(o.timestamp), KIND_SKILL, mm[1], VIA_USER);
            }
          }
          if (!titled && !o.isMeta && !o.isSidechain && sid) {
            const t = textOf(content);
            if (t) { c.title(tool, sid, t); titled = true; }
          }
        }
      }
    }
  }
  for (const [sid, cwd, model, ts, inp, out, cr, cw] of best.values()) c.add(tool, sid, cwd, model, ts, inp, out, cr, cw);
  for (const [id, [sid, cwd, ts, kind, name, via]] of uses) c.call(tool, sid, cwd, ts, kind, name, via, failed.has(id));
  for (const [id, [sid, cwd, ts, cmd]] of bash) c.cmd(tool, sid, cwd, ts, cmd, failed.has(id) ? exitCodes.get(id) ?? -1 : 0);
}

// ================================================================ Codex

function codexRoots(c: Collector, extra: string[]) {
  const homes = [...splitEnv('CODEX_HOME'), path.join(HOME, '.codex')];
  const roots = existing([...homes.flatMap((h) => [path.join(h, 'sessions'), path.join(h, 'archived_sessions')]), ...extra]);
  c.sources.codex.paths = roots;
  // 线程名（Codex 自动生成 / 用户重命名的标题）
  for (const h of new Set(roots.map((r) => path.dirname(r)))) {
    for (const line of readLines(path.join(h, 'session_index.jsonl'))) {
      const o = parse(line);
      if (o?.id && o.thread_name) c.title('codex', o.id, o.thread_name, true);
    }
  }
  const files: string[] = [];
  for (const root of roots) for (const f of walk(root, '.jsonl')) if (c.fileRecent(f)) files.push(f);
  return files;
}

/**
 * 解析单个 Codex rollout 文件，不触碰 Collector 和跨文件去重状态，可在 worker 线程中运行。
 * 结果是按原始行序排列的操作记录，由 applyCodexScan 在主线程按文件顺序回放，保证与串行扫描结果一致。
 * 报错摘要和来源哈希只在确实需要时计算。
 */
function scanCodexFile(f: string) {
  const q0 = { readErrors: QUALITY.readErrors, malformedLines: QUALITY.malformedLines, inferredCalls: QUALITY.inferredCalls };
  const ops: any[] = [];
  const fnCmds = new Map<string, [number | null, unknown]>();
  const fnCodes = new Map<string, number>();
  const fnErrors = new Map<string, string>();
  const fnSources = new Map<string, any>();
  const edits: [number | null, string, string[]][] = [];
  const m0 = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(path.basename(f));
  let sid = m0 ? m0[1] : path.basename(f, '.jsonl');
  let cwd = '', model: string | null = null, title: string | null = null, sub = false;
  let prev: Record<string, number> | null = null;
  // 本文件内的调用行；跨文件去重由回放阶段处理
  const localCalls = new Map<string, any[]>();
  const localById = new Map<unknown, any[][]>();
  const nestedCmds = new Map<string, string[]>();
  const addCall = (id: unknown, ts: number | null, kind: number, name: string, via = VIA_MODEL, bad: boolean | null = null) => {
    const key = id ? `${id}|${kind}|${name}` : `${sid}|${ts}|${kind}|${name}`;
    if (localCalls.has(key)) { if (bad !== null) ops.push(['U', key, bad]); return; }
    const row = [id, ts, kind, name, via, bad, sid, cwd];
    localCalls.set(key, row); ops.push(['C', key, row]);
    let l = localById.get(id); if (!l) localById.set(id, l = []); l.push(row);
  };
  const addEdit = (ts: number | null, name: unknown, args: unknown) => {
    if (!EDIT_TOOL_RE.test(String(name || ''))) return;
    const paths = editedPaths(args);
    if (paths.length) edits.push([ts, String(name), paths]);
  };
  const ev = (kind: string, target: string, ts: number | null, code: number | null, raw: unknown) =>
    ['E', sid, kind, target, ts, code, errorExcerpt(raw), sourceReference(currentSource())];
  for (const line of readLines(f)) {
    if (!(line.includes('token_count') || line.includes('turn_context') || line.includes('session_meta')
      || line.includes('thread_settings') || line.includes('function_call') || line.includes('custom_tool_call')
      || line.includes('McpToolCall') || line.includes('mcp_tool_call_end') || line.includes('CommandExecution')
      || line.includes('exec_command_end') || line.includes('function_call_output')
      || (title === null && (line.includes('user_message') || line.includes('UserMessage'))))) continue;
    const o = parse(line);
    const p = o?.payload;
    if (!p || typeof p !== 'object') continue;
    const typ = o.type, pt = p.type;
    if (typ === 'session_meta') {
      sid = p.id || sid; cwd = p.cwd || cwd; model = p.model || model;
      sub = !!(p.source && typeof p.source === 'object' && 'subagent' in p.source);
      const origin = p.source?.subagent;
      ops.push(['M', 'codex\0' + sid, { subagent: sub, parentId: origin?.thread_spawn?.parent_thread_id || origin?.parent_thread_id || p.parent_thread_id || null }]);
    } else if (typ === 'turn_context') {
      model = p.model || model; cwd = cwd || p.cwd || '';
      ops.push(['T', model]);
    } else if (typ === 'response_item' && (pt === 'function_call' || pt === 'custom_tool_call')) {
      const ts = toMs(o.timestamp), id = p.call_id || p.id;
      const name = String(p.name || ''), ns = typeof p.namespace === 'string' ? p.namespace : '';
      const mcp = ns.startsWith('mcp__') ? mcpName(ns.replace(/_+$/, '') + '__' + name.replace(/^_+/, ''))! : mcpName(name);
      if (mcp) addCall(id, ts, KIND_MCP, mcp);
      else addCall(id, ts, KIND_TOOL, ns ? `${ns}.${name}` : name);
      if (/^(exec_command|shell|local_shell|container\.exec)$/.test(name) && id) {
        const a = typeof p.arguments === 'string' ? parse(p.arguments) : p.arguments;
        const cmd = a?.cmd ?? a?.command;
        if (cmd) fnCmds.set(id, [ts, cmd]);
      }
      // Codex 没有 Skill 事件：模型通过命令读取 SKILL.md 来使用 skill
      const a0 = typeof p.arguments === 'string' ? parse(p.arguments) ?? p.arguments : p.arguments ?? p.input;
      if (/^(exec_command|shell|local_shell|read|read_file)$/i.test(name)) for (const sk of skillReads(a0)) addCall(id, ts, KIND_SKILL, sk, VIA_READ);
      if (name === 'exec') {
        const code = typeof a0 === 'string' ? a0 : a0?.code ?? p.input;
        for (const [i, nested] of nestedCalls(code).entries()) {
          const nk = mcpName(nested.name), nid = String(id) + ':nested:' + i;
          addCall(nid, ts, nk ? KIND_MCP : KIND_TOOL, nk || nested.name, 3);
          QUALITY.inferredCalls++;
          if (/^(exec_command|shell|read|read_file)$/.test(nested.name)) for (const sk of skillReads(nested.args)) addCall(nid, ts, KIND_SKILL, sk, 3);
          if (nested.args?.cmd) {
            fnCmds.set(nid, [ts, nested.args.cmd]);
            let n = nestedCmds.get(String(id)); if (!n) nestedCmds.set(String(id), n = []); if (!n.includes(nid)) n.push(nid);
          }
          addEdit(ts, nested.name, nested.args);
        }
      }
      addEdit(ts, name, p.arguments ?? p.input);
    } else if (typ === 'response_item' && (pt === 'function_call_output' || pt === 'custom_tool_call_output') && p.call_id) {
      const out = typeof p.output === 'string' ? p.output : textBlocks(p.output?.content ?? p.output);
      const m = /Process exited with code (-?\d+)|"exit_code"\s*:\s*(-?\d+)|Exit code:?\s*(-?\d+)/.exec(out);
      const code = m ? Number(m[1] ?? m[2] ?? m[3]) : null;
      if (code !== null) fnCodes.set(p.call_id, code);
      // 只有非零退出码才会用到报错摘要与原文定位，成功输出不做脱敏和哈希
      const failed = code !== null && code !== 0;
      const excerpt = failed ? errorExcerpt(out) : '';
      if (failed) fnSources.set(p.call_id, { ...currentSource(), callId: p.call_id });
      if (excerpt) fnErrors.set(p.call_id, excerpt);
      const result: any = typeof p.output === 'string'
        ? (p.output.includes('isError') ? (() => { try { return JSON.parse(p.output); } catch { return null; } })() : null)
        : p.output;
      const bad = typeof result?.isError === 'boolean' ? result.isError : m && fnCmds.has(p.call_id) ? code !== 0 : null;
      if (bad !== null) {
        const rows = localById.get(p.call_id) || [];
        const needEv = bad && rows.some((r) => r[2] === KIND_MCP || r[2] === KIND_SKILL);
        ops.push(['R', p.call_id, bad, sid, needEv ? errorExcerpt(out) : '', needEv ? sourceReference(currentSource()) : null]);
      }
      const nested = nestedCmds.get(String(p.call_id)) || [];
      if (nested.length === 1 && m) ops.push(['N', String(p.call_id), nested[0], code, excerpt, fnSources.get(p.call_id)]);
    } else if (typ === 'event_msg' && pt === 'item_completed' && p.item?.type === 'CommandExecution') {
      const it = p.item;
      if (!it.id) continue;
      const code = it.exit_code == null ? NaN : Number(it.exit_code);
      const ts = toMs(o.timestamp);
      ops.push(['X', it.id, [ts, it.command, Number.isFinite(code) ? code : -1],
        code !== 0 ? ev('command', commandName(it.command) || 'unknown', ts, Number.isFinite(code) ? code : -1, it.aggregated_output || it.output || it.stderr) : null]);
    } else if (typ === 'event_msg' && pt === 'exec_command_end') {  // 旧版事件
      const code = p.exit_code == null ? NaN : Number(p.exit_code);
      const ts = toMs(o.timestamp);
      ops.push(['X', p.call_id || o.timestamp, [ts, p.command, Number.isFinite(code) ? code : -1],
        code !== 0 ? ev('command', commandName(p.command) || 'unknown', ts, Number.isFinite(code) ? code : -1, p.aggregated_output || p.output || p.stderr) : null]);
    } else if (typ === 'event_msg' && pt === 'item_completed' && p.item?.type === 'McpToolCall') {
      const it = p.item, ts = toMs(o.timestamp);
      addCall(it.id, ts, KIND_MCP, `${it.server || 'unknown'}::${it.tool || ''}`, VIA_MODEL, it.status && it.status !== 'completed');
      if (it.status && it.status !== 'completed') ops.push(ev('mcp', `${it.server || 'unknown'}::${it.tool || ''}`, ts, null, it.error || it.result || it.content));
    } else if (typ === 'event_msg' && pt === 'mcp_tool_call_end') {  // 旧版事件
      const inv = p.invocation || {}, ts = toMs(o.timestamp);
      addCall(p.call_id, ts, KIND_MCP, `${inv.server || 'unknown'}::${inv.tool || ''}`, VIA_MODEL, !!p.result?.Err);
      if (p.result?.Err) ops.push(ev('mcp', `${inv.server || 'unknown'}::${inv.tool || ''}`, ts, null, p.result.Err));
    } else if (typ === 'event_msg' && pt === 'thread_settings_applied') {
      model = p.thread_settings?.model || model;
    } else if (typ === 'event_msg' && pt === 'user_message' && title === null) {
      const t = textOf(p.message);
      if (t) title = (sub ? '[子代理] ' : '') + t;
    } else if (typ === 'event_msg' && pt === 'item_completed' && title === null) {
      const t = p.item?.type === 'UserMessage' ? textOf(p.item.content) : null;
      if (t) title = (sub ? '[子代理] ' : '') + t;
    } else if (typ === 'event_msg' && pt === 'token_count') {
      const info = p.info;
      if (!info || typeof info !== 'object') continue;
      const tot = info.total_token_usage, last = info.last_token_usage;
      // 相邻两次累计量取差值；分叉会话的累计量含父会话，第一条改用 last_token_usage
      let d: Record<string, number> | null;
      if (tot && prev) {
        if (JSON.stringify(tot) === JSON.stringify(prev)) continue;
        d = {};
        for (const k of Object.keys(tot)) d[k] = num(tot[k]) - num(prev[k]);
        if (Object.values(d).some((x) => x < 0)) d = last || tot;
      } else d = last || tot;
      prev = tot || prev;
      if (!d) continue;
      const cached = num(d.cached_input_tokens), cw = num(d.cache_write_input_tokens);
      ops.push(['K', o.timestamp + '|' + JSON.stringify(tot), [model, toMs(o.timestamp), num(d.input_tokens) - cached - cw, d.output_tokens, cached, cw, d.reasoning_output_tokens]]);
    }
  }
  return {
    ops, sid, cwd, model, title, edits, fnCmds: [...fnCmds], fnCodes: [...fnCodes], fnErrors: [...fnErrors], fnSources: [...fnSources],
    quality: { readErrors: QUALITY.readErrors - q0.readErrors, malformedLines: QUALITY.malformedLines - q0.malformedLines, inferredCalls: QUALITY.inferredCalls - q0.inferredCalls },
  };
}
type CodexScan = ReturnType<typeof scanCodexFile>;
type CodexShared = { seen: Set<string>; seenCalls: Map<string, any[]>; seenExec: Set<string> };

/** 按文件顺序回放 scanCodexFile 的结果，处理跨文件去重（分叉会话会复制父会话的调用与 token 事件） */
function applyCodexScan(c: Collector, r: CodexScan, shared: CodexShared, fromWorker: boolean) {
  const { seen, seenCalls, seenExec } = shared;
  if (fromWorker) for (const k of ['readErrors', 'malformedLines', 'inferredCalls'] as const) QUALITY[k] += r.quality[k];
  c.sources.codex.files++;
  const { sid, cwd } = r;
  const fnCodes = new Map(r.fnCodes), fnErrors = new Map(r.fnErrors), fnSources = new Map(r.fnSources);
  const pending: any[][] = [], execs: [number | null, unknown, number][] = [];
  const alive: any[][] = [], aliveById = new Map<unknown, any[][]>(), nestedAlive = new Map<string, any[][]>();
  let firstModel: string | null = null;
  for (const op of r.ops) {
    switch (op[0]) {
      case 'M': c.sessionMeta.set(op[1], op[2]); break;
      case 'T': firstModel = firstModel || op[1]; break;
      case 'K': {
        if (seen.has(op[1])) break;
        seen.add(op[1]);
        firstModel = firstModel || op[2][0];
        pending.push(op[2]);
        break;
      }
      case 'C': {
        const [, key, row] = op, old = seenCalls.get(key);
        if (old) { if (row[5] !== null) old[5] = row[5]; break; }
        seenCalls.set(key, row); alive.push(row);
        let l = aliveById.get(row[0]); if (!l) aliveById.set(row[0], l = []); l.push(row);
        const s = String(row[0]), i = s.indexOf(':nested:');
        if (i >= 0) { const p = s.slice(0, i); let n = nestedAlive.get(p); if (!n) nestedAlive.set(p, n = []); n.push(row); }
        break;
      }
      case 'U': seenCalls.get(op[1])![5] = op[2]; break;
      case 'R': {
        const [, id, bad, evSid, excerpt, source] = op;
        for (const row of aliveById.get(id) || []) {
          row[5] = bad;
          if (bad && (row[2] === KIND_MCP || row[2] === KIND_SKILL)) c.evidenceDone('codex', evSid, row[2] === KIND_MCP ? 'mcp' : 'skill', row[3], row[1], null, excerpt, source);
        }
        break;
      }
      case 'N': {
        const [, id, nk, code, excerpt, source] = op;
        if ((nestedAlive.get(id) || []).filter((row) => row[2] !== KIND_SKILL).length === 1) {
          fnCodes.set(nk, code); if (excerpt) fnErrors.set(nk, excerpt); fnSources.set(nk, source);
        }
        break;
      }
      case 'X': {
        if (seenExec.has(op[1])) break;
        seenExec.add(op[1]); execs.push(op[2]);
        if (op[3]) c.evidenceDone('codex', ...(op[3].slice(1) as [string, string, string, number | null, number | null, string, any]));
        break;
      }
      case 'E': c.evidenceDone('codex', ...(op.slice(1) as [string, string, string, number | null, number | null, string, any])); break;
    }
  }
  // 部分分叉会话的 turn_context 写在 token 事件之后，缺模型的事件用本文件第一个已知模型回填
  const fill = firstModel || r.model;
  for (const [m1, ts, inp, out, cr, cw, reas] of pending) c.add('codex', sid, cwd, m1 || fill, ts, inp, out, cr, cw, reas);
  for (const row of alive) { row[6] = sid; row[7] = cwd; }
  for (const [ts, , paths] of r.edits) c.editPaths('codex', sid, ts, paths);
  for (const [ts, cmd, code] of execs) c.cmd('codex', sid, cwd, ts, cmd, code);
  for (const [id, [ts, cmd]] of r.fnCmds) {
    if (seenExec.has(id) || seenExec.has('fn:' + id) || !fnCodes.has(id)) continue;  // 没有输出的调用无法判断结果，不计
    seenExec.add('fn:' + id);
    c.cmd('codex', sid, cwd, ts, cmd, fnCodes.get(id)!);
    if (fnCodes.get(id) !== 0) c.evidence('codex', sid, 'command', commandName(cmd) || 'unknown', ts, fnCodes.get(id)!, fnErrors.get(id), fnSources.get(id));
  }
  if (r.title) c.title('codex', sid, r.title);
}

function finishCodex(c: Collector, shared: CodexShared) {
  for (const [, ts, kind, name, via, bad, sid, cwd] of shared.seenCalls.values()) c.call('codex', sid, cwd, ts, kind, name, via, bad);
}

/** 串行扫描（测试与单线程环境使用） */
function collectCodex(c: Collector, extra: string[]) {
  const shared: CodexShared = { seen: new Set(), seenCalls: new Map(), seenExec: new Set() };
  for (const f of codexRoots(c, extra)) applyCodexScan(c, scanCodexFile(f), shared, false);
  finishCodex(c, shared);
}

/** 并行线程数：TOKEN_USAGE_THREADS 可覆盖，1 表示串行 */
function scanThreads(files: number): number {
  const env = Number(process.env.TOKEN_USAGE_THREADS);
  const n = Number.isInteger(env) && env > 0 ? env : Math.min(8, Math.max(1, (os.availableParallelism?.() ?? os.cpus().length) - 1));
  return Math.max(1, Math.min(n, files));
}

/** 用 worker 线程并行解析文件，结果按原始文件顺序回放；worker 不可用时回退串行 */
async function collectCodexParallel(c: Collector, extra: string[]) {
  const files = codexRoots(c, extra);
  const threads = scanThreads(files.length);
  if (threads <= 1) {
    const shared: CodexShared = { seen: new Set(), seenCalls: new Map(), seenExec: new Set() };
    for (const f of files) applyCodexScan(c, scanCodexFile(f), shared, false);
    return finishCodex(c, shared);
  }
  const shared: CodexShared = { seen: new Set(), seenCalls: new Map(), seenExec: new Set() };
  const size = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
  // 大文件先派发，避免最后剩一个大文件单独跑
  const queue = files.map((f, i) => [i, size(f)] as [number, number]).sort((a, b) => b[1] - a[1]).map(([i]) => i);
  const results = new Map<number, CodexScan>();
  let next = 0;
  const flush = () => { while (results.has(next)) { applyCodexScan(c, results.get(next)!, shared, true); results.delete(next++); } };
  const workers: Worker[] = [];
  try {
    await Promise.all(Array.from({ length: threads }, () => new Promise<void>((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: { tokenUsageWorker: 'codex' } });
      workers.push(w);
      const feed = () => { const i = queue.shift(); if (i === undefined) { resolve(); return; } w.postMessage({ i, f: files[i] }); };
      w.on('message', (m: any) => { if (m.error) { reject(new Error(m.error)); return; } results.set(m.i, m.r); flush(); feed(); });
      w.on('error', reject);
      w.on('exit', (code) => { if (code !== 0) reject(new Error(`worker 退出码 ${code}`)); });
      feed();
    })));
  } finally { for (const w of workers) void w.terminate(); }
  flush();
  if (next !== files.length) throw new Error(`Codex 并行扫描缺少结果：${next}/${files.length}`);
  finishCodex(c, shared);
}

// ---------------------------------------------------------------- opencode / ZCode 共用的 part 表解析

const OPENCODE_BUILTIN = new Set(('read write edit bash grep glob list patch multiedit task todowrite todoread skill webfetch '
  + 'websearch codesearch invalid question lsp batch apply_patch plan_enter plan_exit').split(' '));

function opencodeMcpServers(): string[] {
  const out: string[] = [];
  const dirs = [process.env.XDG_CONFIG_HOME, path.join(HOME, '.config')].filter(Boolean) as string[];
  for (const d of dirs) for (const n of ['opencode.json', 'opencode.jsonc', 'config.json']) {
    const f = path.join(d, 'opencode', n);
    if (!fs.existsSync(f)) continue;
    // 去掉 jsonc 注释后解析
    const cfg = parse(fs.readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''));
    if (cfg?.mcp && typeof cfg.mcp === 'object') out.push(...Object.keys(cfg.mcp));
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/** 解析一条 tool part，返回 [kind, name, via][]（读取 SKILL.md 时会多出一条 Skill 记录） */
function classifyPartTool(name: string, input: any, servers: string[]): [number, string, number][] {
  const out: [number, string, number][] = [];
  const mcp = mcpName(name);
  if (mcp) out.push([KIND_MCP, mcp, VIA_MODEL]);
  else if (name.toLowerCase() === 'skill') out.push([KIND_SKILL, String(input?.name || input?.skill || 'unknown'), VIA_MODEL]);
  else if (!OPENCODE_BUILTIN.has(name.toLowerCase()) && name.includes('_')) {
    // opencode 的 MCP 工具名为 "服务_工具"：优先按配置里的服务名拆分
    const srv = servers.find((s) => name.startsWith(s + '_'));
    const i = srv ? srv.length : name.indexOf('_');
    out.push([KIND_MCP, name.slice(0, i) + '::' + name.slice(i + 1), VIA_MODEL]);
  } else out.push([KIND_TOOL, name, VIA_MODEL]);
  if (/^(read|view|cat)$/i.test(name) || /bash/i.test(name)) for (const s of skillReads(input)) out.push([KIND_SKILL, s, VIA_READ]);
  return out;
}

function addPartCall(c: Collector, tool: Tool, sid: string, cwd: unknown, created: unknown, d: any, servers: string[], exits?: Map<string, number>, origin:any=null) {
  if (!d || d.type !== 'tool' || !d.tool) return;
  const st = d.state || {};
  const ts = toMs(st.time?.start) ?? toMs(created);
  if (/^bash$/i.test(d.tool) && st.input?.command && (st.status === 'completed' || st.status === 'error')) {
    const known = Number(st.metadata?.exit ?? st.metadata?.exitCode ?? exits?.get(d.callID));
    const code = Number.isFinite(known) && (known !== 0 || st.status !== 'error') ? known : st.status === 'error' ? -1 : 0;
    c.cmd(tool, sid, cwd, ts, st.input.command, code);
    if(code!==0)c.evidence(tool,sid,'command',commandName(st.input.command)||'unknown',ts,code,st.error||st.output,origin);
  }
  c.edit(tool, sid, ts, d.tool, st.input);
  for (const [kind, name, via] of classifyPartTool(String(d.tool), st.input, servers)) {
    c.call(tool, sid, cwd, ts, kind, name, via, st.status === 'error');
    if(st.status==='error'&&(kind===KIND_MCP||kind===KIND_SKILL))c.evidence(tool,sid,kind===KIND_MCP?'mcp':'skill',name,ts,null,st.error,origin);
  }
}

// ================================================================ opencode

async function collectOpencode(c: Collector, extra: string[]) {
  const homes = existing([...dataHomes().map((h) => path.join(h, 'opencode')), ...extra]);
  c.sources.opencode.paths = homes;
  const servers = opencodeMcpServers();
  const seen = new Set<string>();
  const addMsg = (mid: string, sid: string, d: any, dir: string | null, title: string | null) => {
    if (!d || d.role !== 'assistant' || seen.has(mid)) return;
    seen.add(mid);
    const tk = d.tokens || {}, cache = tk.cache || {};
    c.add('opencode', sid, dir || d.path?.cwd || '', d.modelID, toMs(d.time?.created), tk.input,
      num(tk.output) + num(tk.reasoning), cache.read, cache.write, tk.reasoning, d.cost || 0);
    c.title('opencode', sid, title);
  };
  for (const h of homes) {
    const db = path.join(h, 'opencode.db');
    if (fs.existsSync(db)) {
      c.sources.opencode.files++;
      try {
        const [rows, parts] = await queryDb(db, [
          'select m.id as id, m.session_id as sid, m.data as data, s.directory as dir, s.title as title '
          + 'from message m left join session s on s.id = m.session_id',
          'select p.id as pid, p.session_id as sid, p.time_created as t, p.data as data, s.directory as dir from part p '
          + 'left join session s on s.id = p.session_id where p.data like \'%"type":"tool"%\'',
        ]);
        if (!rows) throw new Error('无法读取 message 表（需要 Node ≥ 22.5 的 node:sqlite 或系统 sqlite3 命令）');
        for (const r of rows) if (String(r.data).includes('"assistant"')) addMsg(r.id, r.sid, parse(r.data), r.dir, r.title);
        for (const r of parts || []) addPartCall(c, 'opencode', r.sid, r.dir, r.t, parse(r.data), servers,undefined,{file:db,table:'part',recordId:r.pid,recordHash:digest(r.data)});
      } catch (e) { c.sources.opencode.errors.push(`${db}: ${(e as Error).message}`); }
    }
    // 旧版 JSON 文件存储
    const storage = path.join(h, 'storage');
    if (fs.existsSync(path.join(storage, 'message'))) {
      const meta = new Map<string, [string | null, string | null]>();
      for (const sf of walk(path.join(storage, 'session'), '.json')) {
        const s = parse(fs.readFileSync(sf, 'utf8'));
        if (s?.id) meta.set(s.id, [s.directory ?? null, s.title ?? null]);
      }
      for (const mf of walk(path.join(storage, 'message'), '.json')) {
        if (!c.fileRecent(mf)) continue;
        c.sources.opencode.files++;
        let d: any;
        try { d = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { continue; }
        const sid = d?.sessionID || path.basename(path.dirname(mf));
        const [dir, title] = meta.get(sid) || [null, null];
        addMsg(d?.id || mf, sid, d, dir, title);
      }
      for (const pf of walk(path.join(storage, 'part'), '.json')) {
        if (!c.fileRecent(pf)) continue;
        const d = parse(fs.readFileSync(pf, 'utf8'));
        if (d?.type !== 'tool') continue;
        const sid = d.sessionID || 'unknown';
        addPartCall(c, 'opencode', sid, (meta.get(sid) || [null])[0], null, d, servers,undefined,{file:pf,line:1,recordHash:digest(fs.readFileSync(pf,'utf8'))});
      }
    }
  }
}

// ================================================================ ZCode

async function collectZcode(c: Collector, extra: string[]) {
  const homes = [...splitEnv('ZCODE_HOME'), path.join(HOME, '.zcode')];
  const dbs = existing([...homes.map((h) => path.join(h, 'cli', 'db', 'db.sqlite')), ...extra]);
  c.sources.zcode.paths = dbs;
  // ZCode 的 input 含缓存命中部分，换算成"未缓存输入"，与其他工具口径一致
  const add = (sid: string, cwd: string, model: string, ts: number | null, inp: unknown, out: unknown, reas: unknown, cw: unknown, cr: unknown, title: string) => {
    c.add('zcode', sid, cwd, model, ts, num(inp) - num(cr) - num(cw), out, cr, cw, reas);
    c.title('zcode', sid, title);
  };
  for (const db of dbs) {
    c.sources.zcode.files++;
    try {
      const [usage, msgs, parts, toolUsage] = await queryDb(db, [
        'select mu.session_id as sid, mu.started_at as ts, mu.model_id as model, mu.input_tokens as inp, mu.output_tokens as out, '
        + 'mu.reasoning_tokens as reas, mu.cache_creation_input_tokens as cw, mu.cache_read_input_tokens as cr, '
        + 'mu.assistant_message_id as amid, s.directory as dir, s.title as title from model_usage mu left join session s on s.id = mu.session_id',
        'select m.id as id, m.session_id as sid, m.data as data, s.directory as dir, s.title as title from message m left join session s on s.id = m.session_id',
        'select p.id as pid, p.session_id as sid, p.time_created as t, p.data as data, s.directory as dir from part p '
        + 'left join session s on s.id = p.session_id where p.data like \'%"type":"tool"%\'',
        'select tool_call_id as id, exit_code as code from tool_usage where exit_code is not null',
      ]);
      if (!usage && !msgs) throw new Error('无法读取数据库（需要 Node ≥ 22.5 的 node:sqlite 或系统 sqlite3 命令）');
      const covered = new Set<string>();
      for (const r of usage || []) {
        if (r.amid) covered.add(r.amid);
        add(r.sid, r.dir, r.model, toMs(r.ts), r.inp, r.out, r.reas, r.cw, r.cr, r.title);
      }
      for (const r of msgs || []) {
        if (covered.has(r.id) || !String(r.data).includes('"assistant"')) continue;
        const d = parse(r.data);
        if (!d || d.role !== 'assistant') continue;
        const tk = d.tokens || {}, cache = tk.cache || {};
        add(r.sid, r.dir || d.path?.cwd, d.modelID, toMs(d.time?.created), tk.input, tk.output, tk.reasoning, cache.write, cache.read, r.title);
      }
      const exits = new Map<string, number>((toolUsage || []).map((r) => [r.id, Number(r.code)]));
      for (const r of parts || []) addPartCall(c, 'zcode', r.sid, r.dir, r.t, parse(r.data), [], exits,{file:db,table:'part',recordId:r.pid,recordHash:digest(r.data)});
    } catch (e) { c.sources.zcode.errors.push(`${db}: ${(e as Error).message}`); }
  }
}

// ================================================================ pi / omp

async function collectPiLike(c: Collector, tool: 'pi' | 'omp' | 'openclaw', extra: string[]) {
  const roots = tool === 'openclaw'
    // OpenClaw 基于 pi 内核，会话在 <状态目录>/agents/<agentId>/sessions/*.jsonl；兼容旧名 clawdbot / moltbot
    ? [...splitEnv('OPENCLAW_STATE_DIR').map((p) => path.join(p, 'agents')), ...['.openclaw', '.clawdbot', '.moltbot'].map((d) => path.join(HOME, d, 'agents'))]
    : tool === 'pi'
    ? [...splitEnv('PI_CODING_AGENT_DIR').map((p) => path.join(p, 'sessions')), path.join(HOME, '.pi', 'agent', 'sessions'), path.join(HOME, '.pi-desktop', 'sessions')]
    : [...splitEnv('OMP_CODING_AGENT_DIR').map((p) => path.join(p, 'sessions')), path.join(HOME, '.omp', 'agent', 'sessions')];
  const found = existing([...roots, ...extra]);
  c.sources[tool].paths = found;
  const seen = new Set<string>();
  const seenCalls = new Set<string>();
  for (const root of found) {
    for (const f of walk(root, '.jsonl')) {
      if (!c.fileRecent(f)) continue;
      if (f.includes(path.sep + 'codex-home' + path.sep)) continue;  // OpenClaw 内置 Codex 的 rollout，不是 pi 格式
      c.sources[tool].files++;
      ingestPi(c, tool, readLines(f), path.basename(f, '.jsonl'), seen, seenCalls);
    }
  }
  // 新版 OpenClaw：会话存进每个 agent 的 SQLite（<状态目录>/agents/<agentId>/agent/openclaw-agent.sqlite），
  // transcript_events 每行一个事件（event_json，或 zstd 压缩的 event_zstd），格式与 pi 的 jsonl 行相同
  if (tool !== 'openclaw') return;
  const unzstd = (zlib as any).zstdDecompressSync as ((b: Uint8Array) => Buffer) | undefined;
  for (const root of found) {
    let agents: string[] = [];
    try { agents = fs.readdirSync(root); } catch { continue; }
    for (const a of agents) {
      const db = path.join(root, a, 'agent', 'openclaw-agent.sqlite');
      if (!fs.existsSync(db)) continue;
      c.sources.openclaw.files++;
      const [rows] = await queryDb(db, ['select * from transcript_events order by session_id, seq']);
      if (!rows) { c.sources.openclaw.errors.push(db + ': 无法读取 transcript_events 表（需要 Node ≥ 22.5 的 node:sqlite）'); continue; }
      const bySess = new Map<string, string[]>();
      let skipped = 0;
      for (const r of rows) {
        let ev: string | null = typeof r.event_json === 'string' ? r.event_json : null;
        if (!ev && r.event_zstd) {
          if (!unzstd) { skipped++; continue; }
          try { ev = unzstd(r.event_zstd instanceof Uint8Array ? r.event_zstd : Buffer.from(r.event_zstd)).toString('utf8'); } catch { skipped++; continue; }
        }
        if (!ev) continue;
        const k = String(r.session_id ?? r.sessionId ?? 'unknown');
        let l = bySess.get(k);
        if (!l) bySess.set(k, l = []);
        l.push(ev);
      }
      if (skipped) c.sources.openclaw.errors.push(db + ': ' + skipped + ' 条压缩事件无法解压（需要 Node ≥ 22.15 的 zstd 支持）');
      for (const [sid, lines] of bySess) ingestPi(c, tool, lines, sid, seen, seenCalls);
    }
  }
}

/** 解析一个 pi 格式会话（pi / omp / OpenClaw 共用）：lines 为 jsonl 行或 SQLite 里的事件 JSON */
function ingestPi(c: Collector, tool: 'pi' | 'omp' | 'openclaw', lines: Iterable<string>, sid0: string, seen: Set<string>, seenCalls: Set<string>) {
  let sid = sid0, cwd = '', model: string | null = null, title: string | null = null;
  const calls: [string, number | null, number, string, number][] = [];
  const failed = new Set<string>();
  const exitCodes = new Map<string, number>();
  const bash: [string, number | null, string][] = [];
  for (const line of lines) {
    if (!(line.includes('"usage"') || line.includes('"session') || line.includes('"model_change"') || line.includes('"toolResult"')
      || line.includes('"title"') || (title === null && line.includes('"user"')))) continue;
    const o = parse(line);
    if (!o) continue;
    const typ = o.type;
    if (typ === 'session') { sid = o.id || o.sessionId || sid; cwd = o.cwd || cwd; }
    else if (typ === 'model_change') model = o.modelId || model;
    else if (typ === 'title' && o.title) title = o.title;
    else if (typ === 'session_info' && o.name) title = o.name;
    else if (typ === 'message') {
      const msg = o.message;
      if (msg && typeof msg === 'object') {  // pi / omp CLI
        if (msg.role === 'user' && title === null) title = textOf(msg.content);
        if (msg.role === 'toolResult' && msg.isError && msg.toolCallId) {
          failed.add(msg.toolCallId);
          const m = /exited with code (-?\d+)\s*$/.exec(textBlocks(msg.content));
          if (m) exitCodes.set(msg.toolCallId, Number(m[1]));
        }
        if (msg.role !== 'assistant') continue;
        const ts = toMs(msg.timestamp) ?? toMs(o.timestamp);
        for (const b of Array.isArray(msg.content) ? msg.content : []) {
          if (b?.type !== 'toolCall' || !b.id || seenCalls.has(b.id)) continue;
          seenCalls.add(b.id);
          const name = String(b.name || ''), args = b.arguments || {};
          const mcp = mcpName(name) || (name === 'mcp' && args.server ? `${args.server}::${args.tool || args.name || ''}` : null);
          calls.push([b.id, ts, mcp ? KIND_MCP : KIND_TOOL, mcp || name, VIA_MODEL]);
          if (/^bash$/i.test(name) && args.command) bash.push([b.id, ts, String(args.command)]);
          c.edit(tool, sid, ts, name, args);
          // pi 的 skill 机制：模型用 read 读取 SKILL.md
          if (/^(read|bash)$/i.test(name)) for (const s of skillReads(args)) calls.push([b.id, ts, KIND_SKILL, s, VIA_READ]);
        }
        const u = msg.usage;
        if (!u || typeof u !== 'object') continue;
        const mm = msg.model || model;
        const key = msg.responseId || `${ts}:${mm}:${u.input}:${u.output}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const cost = u.cost && typeof u.cost === 'object' ? u.cost.total : u.cost;
        c.add(tool, sid, cwd, mm, ts, u.input, u.output, u.cacheRead, u.cacheWrite, 0, cost ?? null);
      } else {  // pi Desktop：meta.usage
        const meta = o.meta || {}, u = meta.usage;
        if (o.role === 'user' && title === null) title = textOf(o.blocks);
        if (o.role !== 'assistant' || !u || typeof u !== 'object' || seen.has(o.id)) continue;
        seen.add(o.id);
        c.add(tool, sid, cwd || 'pi Desktop', meta.modelId || model, toMs(o.createdAt), u.inputTokens, u.outputTokens,
          u.cacheReadTokens, u.cacheWriteTokens, u.reasoningTokens);
      }
    }
  }
  for (const [id, ts, kind, name, via] of calls) c.call(tool, sid, cwd, ts, kind, name, via, failed.has(id));
  for (const [id, ts, cmd] of bash) c.cmd(tool, sid, cwd, ts, cmd, failed.has(id) ? exitCodes.get(id) ?? -1 : 0);
  c.title(tool, sid, title);
}

// ================================================================ WorkBuddy / CodeBuddy CLI

async function collectWorkbuddy(c: Collector, extra: string[]) {
  const roots = existing([...splitEnv('WORKBUDDY_HOME').map((p) => path.join(p, 'projects')), path.join(HOME, '.workbuddy', 'projects'),
    ...splitEnv('CODEBUDDY_HOME').map((p) => path.join(p, 'projects')), path.join(HOME, '.codebuddy', 'projects'), ...extra]);
  c.sources.workbuddy.paths = roots;
  // 同一次请求的用量会同时挂在 assistant 消息和 function_call 上：按 messageId 去重
  const seen = new Set<string>();
  const calls = new Map<string, [string, string, number | null, number, string, string | null]>();
  const results = new Map<string, [boolean, number | null]>();
  for (const root of roots) {
    for (const f of walk(root, '.jsonl')) {
      if (!c.fileRecent(f)) continue;
      c.sources.workbuddy.files++;
      for (const line of readLines(f)) {
        if (!(line.includes('"usage"') || line.includes('"function_call') || line.includes('"ai-title"'))) continue;
        const o = parse(line);
        if (!o) continue;
        const sid = o.sessionId || path.basename(f, '.jsonl'), cwd = o.cwd || '', ts = toMs(o.timestamp);
        if (o.type === 'ai-title') { c.title('workbuddy', sid, o.aiTitle, true); continue; }
        const pd = o.providerData || {}, u = pd.usage;
        if (u && typeof u === 'object' && (o.type === 'message' || o.type === 'function_call')) {
          const key = pd.messageId || pd.conversationRequestId + ':' + o.id;
          if (!seen.has(key)) {
            seen.add(key);
            const sumOf = (a: unknown, k: string) => (Array.isArray(a) ? a.reduce((t, x) => t + num(x?.[k]), 0) : 0);
            const cached = sumOf(u.inputTokensDetails, 'cached_tokens'), reas = sumOf(u.outputTokensDetails, 'reasoning_tokens');
            const model = pd.model && pd.model !== 'auto' ? pd.model : pd.requestModelId || pd.requestModelName;
            c.add('workbuddy', sid, cwd, model, ts, num(u.inputTokens) - cached, u.outputTokens, cached, 0, reas);
          }
        }
        if (o.type === 'function_call' && o.callId && !calls.has(o.callId)) {
          const name = String(o.name || ''), args = (typeof o.arguments === 'string' ? parse(o.arguments) : o.arguments) || {};
          const mcp = mcpName(name);
          const kind = mcp ? KIND_MCP : name === 'Skill' && args.skill ? KIND_SKILL : KIND_TOOL;
          c.edit('workbuddy', sid, ts, name, args);
          calls.set(o.callId, [sid, cwd, ts, kind, mcp || (kind === KIND_SKILL ? String(args.skill) : name), /^(bash|shell|execute_command)$/i.test(name) && args.command ? String(args.command) : null]);
        } else if (o.type === 'function_call_result' && o.callId) {
          const tr = pd.toolResult || {}, raw = tr.rawResponse || {};
          const text = typeof o.output === 'string' ? o.output : o.output?.text || textBlocks(tr.content);
          const m = /Exit Code: (-?\d+)/.exec(text || '');
          const code = Number.isFinite(raw.exitCode) ? Number(raw.exitCode) : m ? Number(m[1]) : null;
          results.set(o.callId, [(o.status && o.status !== 'completed') || !!tr.isError || (code !== null && code !== 0), code]);
        }
      }
    }
  }
  for (const [id, [sid, cwd, ts, kind, name, cmd]] of calls) {
    const r = results.get(id);
    c.call('workbuddy', sid, cwd, ts, kind, name, VIA_MODEL, !!r?.[0]);
    if (cmd) c.cmd('workbuddy', sid, cwd, ts, cmd, r ? r[1] ?? (r[0] ? -1 : 0) : 0);
  }
  // 会话标题：桌面端数据库里的标题（含用户手动命名）
  for (const db of existing([path.join(HOME, '.workbuddy', 'workbuddy.db')])) {
    const [rows] = await queryDb(db, ['select id, coalesce(custom_title, title) as title from sessions']);
    for (const r of rows || []) c.title('workbuddy', r.id, r.title);
  }
}

// ================================================================ Kimi Code

function collectKimi(c: Collector, extra: string[]) {
  const roots = existing([...splitEnv('KIMI_CODE_HOME').map((p) => path.join(p, 'sessions')), path.join(HOME, '.kimi-code', 'sessions'), ...extra]);
  c.sources.kimi.paths = roots;
  const states = new Map<string, any>();
  for (const root of roots) {
    for (const f of walk(root, '.jsonl')) {
      if (path.basename(f) !== 'wire.jsonl' || !c.fileRecent(f)) continue;
      c.sources.kimi.files++;
      // 布局：<会话目录>/agents/<main|agent-N>/wire.jsonl，会话信息在 <会话目录>/state.json
      const agentDir = path.dirname(f), inAgents = path.basename(path.dirname(agentDir)) === 'agents';
      const sessDir = inAgents ? path.dirname(path.dirname(agentDir)) : agentDir, agent = inAgents ? path.basename(agentDir) : 'main';
      if (!states.has(sessDir)) states.set(sessDir, parse([...readLines(path.join(sessDir, 'state.json'))].join('\n')) || {});
      const st = states.get(sessDir), sub = agent !== 'main';
      const sid = path.basename(sessDir) + (sub ? ':' + agent : ''), cwd = st.workDir || '';
      let title: string | null = typeof st.title === 'string' ? st.title.replace(/\s+/g, ' ').slice(0, 90) : null;
      const calls = new Map<string, [number | null, number, string, string | null]>();
      const results = new Map<string, [boolean, number | null]>();
      for (const line of readLines(f)) {
        if (!(line.includes('"usage.record"') || line.includes('"tool.call"') || line.includes('"tool.result"') || (title === null && line.includes('"turn.prompt"')))) continue;
        const o = parse(line);
        if (!o) continue;
        if (o.type === 'usage.record') {
          const u = o.usage || {};
          c.add('kimi', sid, cwd, o.model, toMs(o.time), u.inputOther, u.output, u.inputCacheRead, u.inputCacheCreation);
        } else if (o.type === 'turn.prompt' && title === null) title = textOf(o.input);
        else if (o.type === 'context.append_loop_event') {
          const e = o.event || {};
          if (e.type === 'tool.call' && e.toolCallId) {
            const name = String(e.name || ''), args = e.args || {}, mcp = mcpName(name);
            const kind = mcp ? KIND_MCP : name === 'Skill' && args.skill ? KIND_SKILL : KIND_TOOL;
            c.edit('kimi', sid, toMs(o.time), name, args);
            calls.set(e.toolCallId, [toMs(o.time), kind, mcp || (kind === KIND_SKILL ? String(args.skill) : name), /^(bash|shell)$/i.test(name) && args.command ? String(args.command) : null]);
          } else if (e.type === 'tool.result' && e.toolCallId) {
            const r = e.result || {}, m = /exit code:?\s*(-?\d+)/i.exec(String(r.output || '').slice(-200));
            results.set(e.toolCallId, [!!r.isError, m ? Number(m[1]) : null]);
          }
        }
      }
      for (const [id, [ts, kind, name, cmd]] of calls) {
        const r = results.get(id);
        c.call('kimi', sid, cwd, ts, kind, name, VIA_MODEL, !!r?.[0]);
        if (cmd) c.cmd('kimi', sid, cwd, ts, cmd, r?.[0] ? r[1] ?? -1 : 0);
      }
      c.title('kimi', sid, title ? (sub ? '[子代理] ' : '') + title : null);
    }
  }
}

// ================================================================ Hermes Agent（~/.hermes/state.db）

async function collectHermes(c: Collector, extra: string[]) {
  // 每个 profile 各有一个 state.db：<HERMES_HOME>/profiles/<name>/state.db
  const homes = [...splitEnv('HERMES_HOME'), path.join(HOME, '.hermes')];
  const profiles = homes.flatMap((h) => { try { return fs.readdirSync(path.join(h, 'profiles')).map((n) => path.join(h, 'profiles', n, 'state.db')); } catch { return []; } });
  const dbs = existing([...homes.map((h) => path.join(h, 'state.db')), ...profiles, ...extra]);
  c.sources.hermes.paths = dbs;
  for (const db of dbs) {
    c.sources.hermes.files++;
    try {
      const [sess, msgs] = await queryDb(db, ['select * from sessions', "select * from messages where role in ('assistant', 'tool')"]);
      if (!sess) throw new Error('无法读取 sessions 表（需要 Node ≥ 22.5 的 node:sqlite 或系统 sqlite3 命令）');
      // Hermes 按会话累计用量，没有逐次调用的时间：整场会话记在开始时刻
      const meta = new Map<string, [number | null, string]>();
      for (const r of sess) {
        const ts = toMs(r.started_at ?? r.created_at), cwd = r.cwd || r.working_directory || r.workdir || '';
        meta.set(r.id, [ts, cwd]);
        const cost = Number(r.actual_cost_usd) || Number(r.estimated_cost_usd) || 0;
        c.add('hermes', r.id, cwd, r.model, ts, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.reasoning_tokens, cost);
        c.title('hermes', r.id, r.title || (r.parent_session_id ? '[子代理] ' : '') + (r.source || ''));
      }
      const calls = new Map<string, [string, number | null, number, string, string | null]>();
      const results = new Map<string, [boolean, number | null]>();
      for (const r of msgs || []) {
        const ts = toMs(r.timestamp) ?? meta.get(r.session_id)?.[0] ?? null;
        if (r.role === 'assistant' && r.tool_calls) {
          const tcs = typeof r.tool_calls === 'string' ? parse(r.tool_calls) : r.tool_calls;
          for (const t of Array.isArray(tcs) ? tcs : []) {
            const fn = t.function || t, name = String(fn.name || ''), id = t.id || t.call_id;
            if (!id || !name) continue;
            const args = (typeof fn.arguments === 'string' ? parse(fn.arguments) : fn.arguments) || {}, mcp = mcpName(name);
            const kind = mcp ? KIND_MCP : /skill/i.test(name) && (args.name || args.skill) ? KIND_SKILL : KIND_TOOL;
            c.edit('hermes', r.session_id, ts, name, args);
            calls.set(id, [r.session_id, ts, kind, mcp || (kind === KIND_SKILL ? String(args.name || args.skill) : name), /^(terminal|bash|shell)$/i.test(name) && args.command ? String(args.command) : null]);
          }
        } else if (r.role === 'tool' && r.tool_call_id) {
          const body = typeof r.content === 'string' ? parse(r.content) : null;
          const code = body && Number.isFinite(Number(body.exit_code ?? body.exitCode ?? body.returncode)) ? Number(body.exit_code ?? body.exitCode ?? body.returncode) : null;
          results.set(r.tool_call_id, [(code !== null && code !== 0) || !!(body && (body.error || body.success === false)), code]);
        }
      }
      for (const [id, [sid, ts, kind, name, cmd]] of calls) {
        const r = results.get(id), cwd = meta.get(sid)?.[1] || '';
        c.call('hermes', sid, cwd, ts, kind, name, VIA_MODEL, !!r?.[0]);
        if (cmd) c.cmd('hermes', sid, cwd, ts, cmd, r?.[0] ? r[1] ?? -1 : 0);
      }
    } catch (e) { c.sources.hermes.errors.push(`${db}: ${(e as Error).message}`); }
  }
}

// ================================================================ 主题文件（Agent / 用户自定义）

/**
 * 读取主题文件：~/.token-usage/themes/*.json 以及 --theme 指定的文件。
 * 每个文件可以是单个主题、主题数组，或 { "themes": [...] }；kind 为 page-theme / card-theme / card-template。
 * 格式说明见 SKILL.md「自定义主题」。
 */
function loadThemeFiles(extra: string[]): { themes: any[]; errors: string[] } {
  const files: string[] = [];
  const dir = path.join(OUT_DIR, 'themes');
  if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir).sort()) if (n.endsWith('.json')) files.push(path.join(dir, n));
  files.push(...extra);
  const themes: any[] = [], errors: string[] = [];
  const kinds = new Set(['page-theme', 'card-theme', 'card-template']);
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      const list = Array.isArray(d) ? d : Array.isArray(d?.themes) ? d.themes : [d];
      for (const t of list) {
        if (!t || typeof t !== 'object') continue;
        if (t.kind && !kinds.has(t.kind)) { errors.push(`${path.basename(f)}: 未知 kind "${t.kind}"`); continue; }
        if (!t.kind && !t.vars && !t.colors && !t.background && !t.theme) { errors.push(`${path.basename(f)}: 缺少 kind`); continue; }
        themes.push({ ...t, id: t.id || path.basename(f, '.json') + (list.length > 1 ? '-' + themes.length : ''), file: path.basename(f) });
      }
    } catch (e) { errors.push(`${path.basename(f)}: ${(e as Error).message}`); }
  }
  return { themes, errors };
}

// ================================================================ 输出

function buildPayload(c: Collector, pricing: Pricing, only: Tool[], filter: { since: string | null; until: string | null }, themes: any[] = []) {
  const sess = [...c.sessions.values()].sort((a, b) => a.start - b.start);
  const sessIdx = new Map(sess.map((s, i) => [s.tool + '\0' + s.sid, i]));
  const intern = () => { const arr: string[] = [], m = new Map<string, number>(); return { arr, id(v: string) { if (!m.has(v)) { m.set(v, arr.length); arr.push(v); } return m.get(v)!; } }; };
  const projects = intern(), models = intern(), days = intern(), names = intern(), cmdNames = intern();
  const sessions = sess.map((s) => [TOOLS.indexOf(s.tool), s.sid, projects.id(s.project), c.titles.get(s.tool + '\0' + s.sid) || '', s.start, s.end]);
  const unpriced = new Map<string, number>();
  const rows: number[][] = [];
  const costCoverage = {loggedTokens:0,estimatedTokens:0,unknownTokens:0,reportedCalls:0};
  for (const r of [...c.rows.values()].sort((a, b) => a.day.localeCompare(b.day))) {
    const [calls, inp, out, cr, cw, reas, reported, ui=inp, uo=out, ur=cr, uw=cw, loggedTokens=0, reportedCalls=0] = r.v;
    const estimate = pricing.costCny(r.model, ui, uo, ur, uw);
    const unknownTokens = estimate === null ? ui+uo+ur+uw : 0;
    if (unknownTokens) unpriced.set(r.model, (unpriced.get(r.model) || 0) + unknownTokens);
    const cost = reported * pricing.rate + (estimate ?? 0);
    costCoverage.loggedTokens += loggedTokens; costCoverage.estimatedTokens += estimate === null ? 0 : ui+uo+ur+uw; costCoverage.unknownTokens += unknownTokens;
    costCoverage.reportedCalls += reportedCalls;
    rows.push([sessIdx.get(r.tool + '\0' + r.sid)!, models.id(r.model), days.id(r.day), r.hour, calls, inp, out, cr, cw, reas, Math.round(cost * 1e6) / 1e6, loggedTokens, estimate === null ? 0 : ui+uo+ur+uw, unknownTokens, reportedCalls]);
  }
  // 工具调用：[会话, 类型(0 工具/1 MCP/2 Skill), 名称, 日期, 小时, 来源(Skill: 0 模型/1 用户命令/2 读取 SKILL.md), 次数, 失败]
  const calls = [...c.calls.values()].sort((a, b) => a.day.localeCompare(b.day))
    .map((a) => [sessIdx.get(a.tool + '\0' + a.sid)!, a.kind, names.id(a.name), days.id(a.day), a.hour, a.via, a.n, a.err, a.known]);
  // 命令执行：[会话, 命令名, 日期, 小时, 退出码(未知时成功 0 / 失败 -1), 次数]
  const cmds = [...c.cmds.values()].sort((a, b) => a.day.localeCompare(b.day))
    .map((a) => [sessIdx.get(a.tool + '\0' + a.sid)!, cmdNames.id(a.name), days.id(a.day), a.hour, a.code, a.n]);
  return {
    version: 5, skillVersion: VERSION, costCoverage, quality: {...QUALITY}, snapshotKind: 'full',
    sessionMeta: Object.fromEntries(c.sessionMeta), errorEvidence:[...c.errorEvidence.values()],
    generatedAt: Date.now(),
    host: os.hostname(),
    user: os.userInfo().username,
    tools: TOOLS.map((id) => ({ id, label: TOOL_LABEL[id] })),
    sessions,
    projects: projects.arr,
    models: models.arr,
    days: days.arr,
    rows,
    callNames: names.arr,
    calls,
    cmdNames: cmdNames.arr,
    cmds,
    unpriced: [...unpriced.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]),
    /** [会话下标, 代码文件编辑次数, 其他文件编辑次数] */
    edits: [...c.edits].filter(([k]) => sessIdx.has(k)).map(([k, v]) => [sessIdx.get(k)!, v[0], v[1]]),
    sources: Object.fromEntries(only.filter((t) => c.sources[t].calls || c.sources[t].toolCalls).map((t) => [t, c.sources[t]])),
    filter,
    themes,
    pricingMatches: Object.fromEntries(pricing.matches),
    currency: { code: 'CNY', symbol: '¥', usd_cny: pricing.rate, updated_at: PRICE_DATE, source: 'models.dev', pricingHash:digest(pricing.table) },
  };
}

// ================================================================ 评分与建议（与看板共用同一份实现）

const INSIGHTS_JS = String.raw`/**
 * 评分、诊断与成就徽章引擎：纯函数，看板页面和命令行 --summary 共用同一份实现。
 * 规则由工程稳定性、成本与模型、Agent 协作、节奏与投入四个视角讨论后汇总，阈值按真实重度用户数据校准。
 * 输入均已按当前筛选过滤（粒度：工具 × 会话 × 小时）：
 *   rows : { tool, s, proj, model, day, h, ts, calls, inp, out, cr, cw, reas, tok, cost }
 *   calls: { tool, s, kind(0 工具/1 MCP/2 Skill), name, via, n, err, ts }
 *   cmds : { tool, s, name, prog, code, n, ts }
 *   opt  : { toolLabel, now, spanDays, strict, unpriced, role('tech' | 'nontech' | 'auto'), sessions: { [s]: { tool, title, start, end, proj } } }
 * 所有结论都是基于本地日志的粗略估计。
 */
function computeInsights(rows, calls, cmds, opt) {
  opt = opt || {};
  var L = opt.toolLabel || {}, now = opt.now || Date.now(), DAY = 864e5;
  // ---------- 通用工具
  function sum(a, f) { var t = 0; for (var i = 0; i < a.length; i++) t += typeof f === 'function' ? f(a[i]) : a[i][f]; return t; }
  function group(a, kf, vf) {
    var m = new Map();
    for (var i = 0; i < a.length; i++) { var k = kf(a[i]); if (k === undefined) continue; m.set(k, (m.get(k) || 0) + (vf ? vf(a[i]) : 1)); }
    return Array.from(m.entries()).sort(function (x, y) { return y[1] - x[1]; });
  }
  function bucket(a, kf) { var m = new Map(); a.forEach(function (x) { var k = kf(x); if (k === undefined) return; var l = m.get(k); if (!l) m.set(k, l = []); l.push(x); }); return m; }
  function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
  function lin(x, x0, y0, x1, y1) { return clamp(y0 + (x - x0) * (y1 - y0) / (x1 - x0), Math.min(y0, y1), Math.max(y0, y1)); }
  function quant(a, p) { if (!a.length) return 0; var s = a.slice().sort(function (x, y) { return x - y; }); return s[Math.floor(p * (s.length - 1))]; }
  function fmt(n) {
    n = +n || 0; var a = Math.abs(n), t = function (v) { return v.toFixed(1).replace(/\.0$/, ''); };
    if (a >= 1e8) return t(n / 1e8) + '亿'; if (a >= 1e4) return t(n / 1e4) + '万';
    return Math.round(n).toLocaleString('zh-CN');
  }
  function pct(a, b) { return b ? a / b * 100 : 0; }
  function ps(p) { return p >= 10 || p === 0 ? Math.round(p) + '%' : p.toFixed(1) + '%'; }
  function money(n) { return '¥' + (n >= 1e6 ? fmt(n) : n >= 100 ? Math.round(n).toLocaleString('zh-CN') : n.toFixed(2)); }
  function base(p) { if (!p) return '未知项目'; var s = String(p).replace(/[\\/]+$/, '').split(/[\\/]/); return s[s.length - 1] || p; }
  function dkey(t) { var d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function dts(k) { return new Date(String(k).replace(/-/g, '/')).getTime(); }
  function sod(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
  var TODAY = sod(now);

  // ---------- 会话元数据：识别子代理与自动化任务（它们不代表「人」的作息与投入）
  var SM = opt.sessions || {};
  function meta(s) { return SM[s] || {}; }
  function titleOf(s) { return String(meta(s).title || '').trim(); }
  function projOf(s) { return meta(s).proj || ''; }
  function isSub(s) { return meta(s).subagent === true || /^\[子代理\]/.test(titleOf(s)); }
  var sessIds = new Set();
  rows.forEach(function (r) { sessIds.add(r.s); }); calls.forEach(function (c) { sessIds.add(c.s); }); cmds.forEach(function (x) { sessIds.add(x.s); });
  var tGroups = new Map();
  sessIds.forEach(function (s) {
    var t = titleOf(s); if (!t || isSub(s)) return;
    var k = t.slice(0, 40), g = tGroups.get(k) || { ss: [], days: new Set() };
    g.ss.push(s); if (meta(s).start) g.days.add(dkey(meta(s).start)); tGroups.set(k, g);
  });
  var autoSess = new Set(), autoGroups = [];
  tGroups.forEach(function (g, k) { if (g.ss.length >= 10 && g.days.size >= 7) { autoGroups.push({ title: k, ss: g.ss }); g.ss.forEach(function (s) { autoSess.add(s); }); } });
  function isHuman(s) { return !isSub(s) && !autoSess.has(s); }
  var subCount = 0; sessIds.forEach(function (s) { if (isSub(s)) subCount++; });
  var hrows = rows.filter(function (r) { return isHuman(r.s); });

  // ---------- 基础统计
  var tok = sum(rows, 'tok'), cost = sum(rows, 'cost'), inp = sum(rows, 'inp'), cr = sum(rows, 'cr'), cw = sum(rows, 'cw');
  var sessKeys = new Set(); rows.forEach(function (r) { sessKeys.add(r.s); });
  var byTool = group(rows, function (r) { return r.tool; }, function (r) { return r.tok; });
  var byModel = group(rows, function (r) { return r.model; }, function (r) { return r.tok; });
  var byProj = group(rows, function (r) { return r.proj; }, function (r) { return r.tok; });
  var hit = pct(cr, cr + inp + cw);
  // 人的作息：只看人发起的会话
  var hDay = new Map(), hDayHours = new Map();
  hrows.forEach(function (r) { hDay.set(r.day, (hDay.get(r.day) || 0) + r.tok); var hs = hDayHours.get(r.day) || new Set(); hs.add(r.h); hDayHours.set(r.day, hs); });
  var hActive = Array.from(hDay.keys()).filter(function (k) { return hDay.get(k) > 0; }).sort();
  var span = opt.spanDays || (hActive.length ? Math.round((TODAY - dts(hActive[0])) / DAY) + 1 : 1);
  var medDay = quant(Array.from(hDay.values()), 0.5), p90Day = quant(Array.from(hDay.values()), 0.9);
  var best = 0, cur = 0, prev = null;
  hActive.forEach(function (k) { var t = dts(k); cur = prev !== null && Math.round((t - prev) / DAY) === 1 ? cur + 1 : 1; prev = t; if (cur > best) best = cur; });
  // 不休息天数：休息日 = 没用或用量不到中位数 10%
  var noRest = 0, noRestMax = 0, curNoRest = 0, hadRest = false;
  if (hActive.length) for (var t0 = dts(hActive[0]); t0 <= TODAY; t0 += DAY) {
    var v0 = hDay.get(dkey(t0)) || 0;
    if (v0 > medDay * 0.1) { noRest++; if (noRest > noRestMax) noRestMax = noRest; } else { if (t0 < TODAY) hadRest = true; noRest = 0; }
    curNoRest = noRest;
  }

  // ---------- 命令分类
  var BENIGN1 = { rg: 1, grep: 1, egrep: 1, fgrep: 1, ag: 1, diff: 1, cmp: 1, test: 1, '[': 1, '[[': 1, lsof: 1, pgrep: 1, kill: 1, ps: 1 };
  var TEST_RE = /^((mvn|mvnw|gradle|gradlew) (test|test-compile|verify|check)|(npm|pnpm|yarn|bun) (test|run)|npx (vitest|jest|playwright|tsc|eslint)|pytest|python3? -m pytest|(go|cargo) test)$/;
  var SERVICE_RE = /^((npm|pnpm|yarn) (start|dev)|(mvn|mvnw) spring-boot:run|jshell|docker run|python3? -m http\.server|mise run|dev\.sh|run\.sh|start\.sh)$/;
  var PASSTHRU = { npm: 1, npx: 1, pnpm: 1, yarn: 1, mvn: 1, mvnw: 1, node: 1, python: 1, python3: 1, bash: 1, sh: 1, zsh: 1 };
  var gitStat = new Map();
  cmds.forEach(function (x) { if (x.name !== 'git status') return; var p = projOf(x.s), o = gitStat.get(p) || [0, 0]; if (x.code === 0) o[0] += x.n; else if (x.code === 128) o[1] += x.n; gitStat.set(p, o); });
  var norepo = new Set(); gitStat.forEach(function (o, p) { if (o[1] >= 5 && o[0] / (o[0] + o[1]) <= 0.1) norepo.add(p); });
  function cls(x) {
    if (x.code === 0) return 'ok';
    if (x.code === 130) return 'int';
    if (!opt.strict && x.code === 1 && (BENIGN1[x.prog] || x.name === 'git diff')) return 'benign';
    if (x.prog === 'git' && x.code === 128 && norepo.has(projOf(x.s))) return 'norepo';
    if (x.code === 1 && TEST_RE.test(x.name)) return 'test';
    return 'fail';
  }
  cmds.forEach(function (x) { x._c = cls(x); });
  var cmdN = sum(cmds, 'n'), cmdFail = sum(cmds, function (x) { return x._c === 'fail' ? x.n : 0; });
  var cmdSample = sum(cmds, function (x) { return x._c === 'ok' || x._c === 'benign' || x._c === 'fail' ? x.n : 0; });
  var cmdRate = cmdSample ? 1 - cmdFail / cmdSample : 1;

  // ---------- 岗位：是否涉及项目代码。改过代码文件，或运行过 git / 构建 / 测试 / 包管理等开发命令的会话，算作涉及项目代码；
  //            至少 3 个本人会话涉及、并且占本人会话 5% 以上即为技术岗位（偶尔让 AI 写个小脚本不算），否则为非技术岗位（产品、运营、HR、设计、管理等）
  var DEV_PROG = /^(git|npm|npx|pnpm|yarn|bun|deno|tsc|mvn|mvnw|gradle|gradlew|javac|cargo|rustc|go|pip|pip3|uv|poetry|pytest|make|cmake|gcc|clang|swift|xcodebuild|dotnet|composer|bundle|vitest|jest|eslint|prettier)$/;
  var hs0 = new Set(); hrows.forEach(function (r) { hs0.add(r.s); });
  var CE = opt.codeEdits || {}, codeSess = new Set(), devSess = new Set(), devN = 0, codeN = 0;
  hs0.forEach(function (s) { if (CE[s] > 0) { codeSess.add(s); codeN += CE[s]; } });
  cmds.forEach(function (x) { if (DEV_PROG.test(x.prog)) { devN += x.n; if (hs0.has(x.s)) devSess.add(x.s); } });
  var codeProjSess = new Set(); codeSess.forEach(function (s) { codeProjSess.add(s); }); devSess.forEach(function (s) { codeProjSess.add(s); });
  var devShare = hs0.size ? codeProjSess.size / hs0.size : 0;
  var roleAuto = codeProjSess.size >= 3 && devShare >= 0.05 ? 'tech' : 'nontech';
  var role = opt.role === 'tech' || opt.role === 'nontech' ? opt.role : roleAuto, NT = role === 'nontech';
  var roleName = NT ? '非技术岗位' : '技术岗位';
  var W = NT ? { cmd: 5, tool: 20, cache: 15, rhythm: 20, model: 15, eco: 25 } : { cmd: 25, tool: 20, cache: 20, rhythm: 15, model: 10, eco: 10 };

  // ---------- 工具调用
  var mcp = calls.filter(function (c) { return c.kind === 1; }), skills = calls.filter(function (c) { return c.kind === 2; }), tools = calls.filter(function (c) { return c.kind === 0; });
  var SHELL_RE = /^(Bash|bash|exec|exec_command|shell|local_shell|PowerShell|container\.exec|write_stdin)$/;
  var healthTools = tools.filter(function (c) { return c.tool !== 'codex' && !SHELL_RE.test(c.name); });  // Codex 内置工具不记录失败状态
  var mcpN = sum(mcp, 'n'), mcpErr = sum(mcp, 'err'), htN = sum(healthTools, 'n'), htErr = sum(healthTools, 'err');
  var servers = group(mcp, function (c) { return String(c.name).split('::')[0].replace(/-/g, '_'); }, function (c) { return c.n; });
  var skillList = group(skills, function (c) { return c.name; }, function (c) { return c.n; });
  var allCallN = sum(calls, 'n');

  // ---------- 维度评分
  var dims = [];
  function dim(key, name, weight, score, value, desc) { dims.push({ key: key, name: name, weight: weight, score: score === null ? null : Math.round(score), value: value, desc: desc }); }
  dim('cmd', '命令稳定性', W.cmd, cmdSample >= 20 ? lin(cmdRate, 0.7, 30, 0.97, 100) : null,
    cmdN ? '成功率 ' + ps(cmdRate * 100) + ' · 执行 ' + fmt(cmdN) + ' 次' : '暂无命令记录',
    (NT ? '非技术岗位很少直接跑命令，这一项只占很小的权重；' : '') + '命令一次跑通的比例；测试红灯、Ctrl-C 中断、在非 Git 目录执行 git，以及 grep / rg / lsof 等的「无匹配」都算正常');
  var knownCalls = sum(mcp.concat(healthTools), function(c){return c.known == null ? c.n : c.known;});
  var callFail = (mcpErr + htErr) / Math.max(1, knownCalls);
  dim('tool', '工具调用健康度', W.tool, knownCalls >= 20 ? lin(callFail, 0.15, 40, 0.01, 100) : null,
    '已知结果成功率 ' + (knownCalls ? ps(100 - callFail * 100) : '未知') + ' · MCP ' + fmt(mcpN) + ' 次 · 其他工具 ' + fmt(htN) + ' 次',
    'MCP 与编辑、读取等工具调用成功的比例；Shell 类工具算在命令稳定性里，Codex 内置工具不记录调用状态，不计入');
  var tm = new Map();
  rows.forEach(function (r) { var k = r.tool + '|' + r.model, o = tm.get(k) || { inp: 0, cr: 0, cw: 0, cost: 0, tok: 0 }; o.inp += r.inp; o.cr += r.cr; o.cw += r.cw; o.cost += r.cost; o.tok += r.tok; tm.set(k, o); });
  var wHit = 0, wSum = 0; tm.forEach(function (o) { var den = o.inp + o.cr + o.cw; if (!den) return; var w = o.cost || o.tok / 1e6; wHit += w * o.cr / den; wSum += w; });
  var costHit = wSum ? wHit / wSum : 0;
  dim('cache', '缓存效率', W.cache, inp + cr + cw > 0 ? lin(costHit, 0.5, 30, 0.95, 100) : null,
    '费用加权命中 ' + ps(costHit * 100) + ' · 整体命中 ' + ps(hit), '按「工具 × 模型」计算缓存命中率，再按费用加权，避免被某个便宜组合掩盖');
  var activeRatio = hActive.length / Math.max(1, span);
  dim('rhythm', '使用节奏', W.rhythm, hActive.length ? lin(activeRatio, 0.1, 40, 0.7, 100) - (noRestMax >= 30 ? 10 : 0) : null,
    '活跃 ' + hActive.length + ' / ' + span + ' 天 · 最长连续 ' + best + ' 天', '人发起的会话（已排除自动化任务与子代理）的活跃天数占比；连续 30 天以上没有休息日扣 10 分');
  // 模型成本效率：极小会话里用了远贵于同工具最便宜模型的旗舰模型，差价视为可避免花费
  var SYS_MODEL = /auto-review|unknown/;
  var mp = new Map(); rows.forEach(function (r) { if (SYS_MODEL.test(r.model)) return; var k = r.tool + '|' + r.model, o = mp.get(k) || [0, 0]; o[0] += r.tok; o[1] += r.cost; mp.set(k, o); });
  var cheap = {}; mp.forEach(function (o, k) { if (o[0] < 1e6 || !o[1]) return; var t = k.split('|')[0], p = o[1] / o[0] * 1e6; if (cheap[t] === undefined || p < cheap[t]) cheap[t] = p; });
  var sessCalls = new Map(); hrows.forEach(function (r) { sessCalls.set(r.s, (sessCalls.get(r.s) || 0) + r.calls); });
  var avoid = 0, smallFlag = new Set();
  hrows.forEach(function (r) {
    if ((sessCalls.get(r.s) || 0) > 5 || SYS_MODEL.test(r.model) || !r.tok) return;
    var c0 = cheap[r.tool], o = mp.get(r.tool + '|' + r.model); if (c0 === undefined || !o) return;
    var p = o[1] / o[0] * 1e6; if (p >= c0 * 3) { avoid += Math.max(0, r.cost - r.tok * c0 / 1e6); smallFlag.add(r.s); }
  });
  var avoidShare = cost ? avoid / cost : 0;
  dim('model', '模型成本效率', W.model, cost > 0 ? lin(avoidShare, 0.2, 40, 0, 100) : null,
    '可避免花费约 ' + money(avoid) + '（占 ' + ps(avoidShare * 100) + '）', '快速问答这类极小会话（≤ 5 次调用）用了比同工具最便宜模型贵 3 倍以上的模型，差价视为可避免；编码主力用旗舰模型不扣分');
  var hSess = new Set(); hrows.forEach(function (r) { hSess.add(r.s); });
  var skillSess = new Set(); skills.forEach(function (c) { if (hSess.has(c.s)) skillSess.add(c.s); });
  var coverage = hSess.size ? skillSess.size / hSess.size : 0;
  dim('eco', '工具生态', W.eco, calls.length ? clamp(40 + coverage * 120, 0, 90) + Math.min(10, servers.length) : null,
    ps(coverage * 100) + ' 的会话用到 Skill · ' + skillList.length + ' 个 Skill · ' + servers.length + ' 个 MCP 服务', '用过 Skill 的会话占比（装得多不等于用得好），外加 MCP 服务种类');

  // ---------- 问题与建议
  var issues = [];
  function add(level, cat, title, detail, advice, grp) { issues.push({ level: level, cat: cat, title: title, detail: detail || '', advice: advice, group: grp || title }); }
  var CODE_MEAN = { '-1': '失败（未记录退出码）', 1: '一般错误', 2: '用法 / 参数错误', 124: '超时', 126: '无执行权限', 127: '命令不存在', 128: '致命错误', 129: '参数错误',
    130: '被中断（Ctrl-C）', 137: '被强制结束 / 内存不足', 139: '段错误', 141: '管道断开', 143: '被终止', 254: '程序自定义错误', 255: '致命错误' };
  var PROG_CODE = { curl: { 3: 'URL 格式错误', 6: '无法解析域名', 7: '无法连接服务器', 22: 'HTTP 返回错误状态', 28: '请求超时', 35: 'SSL 握手失败', 52: '服务器无响应', 56: '接收数据失败' } };
  function codeMean(c, prog) { var pm = prog && PROG_CODE[prog]; return (pm && pm[c]) || CODE_MEAN[c] || (c > 128 && c < 160 ? '被信号 ' + (c - 128) + ' 结束' : '程序自定义错误'); }
  function codeList(list, prog) { return group(list, function (x) { return x.code; }, function (x) { return x.n; }).slice(0, 3).map(function (e) { return (e[0] === -1 ? '?' : e[0]) + '（' + codeMean(e[0], prog) + '）× ' + fmt(e[1]); }).join('，'); }
  function titleShort(s) { var t = titleOf(s); return t ? '「' + (t.length > 18 ? t.slice(0, 18) + '…' : t) + '」' : '某会话'; }
  var PROG_ADVICE = {
    node: '多为脚本报错或缺模块，确认运行目录与依赖；复杂脚本先在本地跑通再交给 Agent',
    python: '检查虚拟环境与依赖（venv / uv），在项目说明写明 Python 版本和运行方式', python3: '检查虚拟环境与依赖（venv / uv），在项目说明写明 Python 版本和运行方式',
    pip: '检查虚拟环境与镜像源，避免装到系统 Python', pip3: '检查虚拟环境与镜像源，避免装到系统 Python',
    docker: '确认 Docker 守护进程已启动、镜像可拉取', kubectl: '确认 kubeconfig 上下文与权限', make: '把常用 make 目标写进项目说明，避免 Agent 猜目标名',
    npm: '把验证过的 install / test / build 命令写进 AGENTS.md / CLAUDE.md，避免 Agent 反复试错', npx: '尽量用项目脚本（npm run xxx）代替临时 npx 调用',
    mvn: '提供可在本地跑通的最小命令（-pl 模块、-Dtest=类），准备好离线依赖或镜像', sed: 'macOS 自带 BSD sed，与 GNU 语法不同；在项目说明里注明，或安装 gnu-sed',
    cat: '多为文件路径不对：在 AGENTS.md 放一份目录索引，要求先用 rg --files 定位再读取',
  };
  // 1) 环境缺失（127）：按复发的会话数和天数判级
  bucket(cmds.filter(function (x) { return x.code === 127; }), function (x) { return x.prog; }).forEach(function (list, prog) {
    var ss = new Set(list.map(function (x) { return x.s; })), days = new Set(list.map(function (x) { return dkey(x.ts); }));
    if (ss.size < 3 || days.size < 2) return;  // 只出现在一两个会话的，多为管道后段命令缺失，不报
    add(ss.size >= 5 ? 3 : 2, '环境', '装好 ' + prog + '，Agent 能少走一段弯路', '在 ' + ss.size + ' 个会话、' + days.size + ' 天里都想用到它（共 ' + fmt(sum(list, 'n')) + ' 次）',
      '安装该工具' + (prog === 'mysql' ? '（如 brew install mysql-client）' : '') + '并确认 Agent 运行环境的 PATH 能找到；或在 AGENTS.md 写明替代方案，Agent 就能直接选对路', 'env-missing');
  });
  var permN = sum(cmds.filter(function (x) { return x.code === 126; }), 'n');
  if (permN >= 3) add(2, '环境', '给脚本补上执行权限，运行会更顺', '涉及 ' + fmt(permN) + ' 次（退出码 126）', '给脚本加 chmod +x，或用 bash xx.sh 执行；也可以确认一下沙箱对该目录的权限');
  // 2) 测试失败后没有恢复（区分正常的 TDD 红灯）
  var stuck = [];
  bucket(cmds.filter(function (x) { return TEST_RE.test(x.name); }), function (x) { return x.s; }).forEach(function (list, s) {
    var fails = sum(list, function (x) { return x.code !== 0 && x._c !== 'int' ? x.n : 0; });
    if (fails < 4) return;
    var lastTs = Math.max.apply(null, list.map(function (x) { return x.ts; }));
    var okLast = list.some(function (x) { return x.ts === lastTs && x.code === 0; });
    if (!okLast) stuck.push([s, fails]);
  });
  if (stuck.length) {
    stuck.sort(function (a, b) { return b[1] - a[1]; });
    add(stuck.length >= 5 || stuck[0][1] >= 10 ? 3 : 2, '命令', stuck.length + ' 个会话正在攻坚测试，一条最小测试命令能帮 Agent 更快通关',
      '例如 ' + stuck.slice(0, 3).map(function (e) { return titleShort(e[0]) + ' 尝试了 ' + e[1] + ' 次'; }).join('、'),
      '提供能单独跑通的最小测试命令（-pl 模块 -Dtest=类、vitest run 文件）；约定连续 3 次未通过就先汇报思路，协作会更高效', 'test');
  }
  // 3) 原地重试：同会话、同命令、同一小时失败 ≥ 5 且没有成功
  var loops = [];
  bucket(cmds, function (x) { return x.s + '|' + x.name + '|' + x.ts; }).forEach(function (list) {
    var f = sum(list, function (x) { return x._c === 'fail' || x._c === 'test' ? x.n : 0; }), ok = sum(list, function (x) { return x.code === 0 ? x.n : 0; });
    if (f >= 5 && ok === 0) loops.push([list[0].name, f, list[0].s]);
  });
  if (loops.length) {
    var lg = group(loops, function (e) { return e[0]; }, function (e) { return 1; });
    add(loops.length >= 15 ? 3 : loops.length >= 5 ? 2 : 1, '协作', 'Agent 有 ' + loops.length + ' 处在同一条命令上坚持不懈，换个思路会更快',
      '涉及 ' + lg.slice(0, 4).map(function (e) { return e[0] + ' × ' + e[1]; }).join('、'),
      '在 AGENTS.md 约定「同一命令两次没成功就换思路或询问」，再附上正确的命令示例，Agent 会更快找到出口', 'retry');
  }
  // 4) 跨会话重复踩坑：同项目同命令在 ≥ 5 个会话里都失败过 → 项目说明缺这条命令
  var pc = new Map();
  bucket(cmds.filter(function (x) { return x._c === 'fail' || x._c === 'test'; }), function (x) { return x.s + '|' + x.name; }).forEach(function (list, k) {
    if (sum(list, 'n') < 2 || !isHuman(list[0].s) || /^(cat|sed|nl|head|tail|ls|rg|grep|find|wc|echo)$/.test(list[0].prog)) return;  // 读文件类失败由「路径猜错」规则负责
    var key = projOf(list[0].s) + '|' + list[0].name; pc.set(key, (pc.get(key) || 0) + 1);
  });
  var pcTop = Array.from(pc.entries()).filter(function (e) { return e[1] >= 5; }).sort(function (a, b) { return b[1] - a[1]; });
  if (pcTop.length) add(pcTop[0][1] >= 20 ? 3 : 2, '协作', '把 ' + pcTop.length + ' 条常用命令写进项目说明，能省下大量摸索时间',
    pcTop.slice(0, 3).map(function (e) { var p = e[0].split('|'); return base(p[0]) + ' 的 ' + p[1] + '（' + e[1] + ' 个会话都用到）'; }).join('、'),
    '把验证过的 build / test 命令（含模块和单测参数）写进 AGENTS.md / CLAUDE.md，新会话一上手就能用对', 'doc');
  // 5) 前台启动长驻服务被卡住或打断
  var svc = cmds.filter(function (x) { return SERVICE_RE.test(x.name) || SERVICE_RE.test(x.prog); });
  var svcBad = svc.filter(function (x) { return x.code === -1 || x.code === 1 || x.code === 130 || x.code === 143; });
  if (sum(svcBad, 'n') >= 5) {
    var onlyStuck = svcBad.every(function (x) { return x.code === -1 || x.code === 130; });
    add(onlyStuck && sum(svcBad, 'n') >= 10 ? 3 : 2, '环境', '服务改为后台启动，联调会更流畅',
      group(svcBad, function (x) { return x.name; }, function (x) { return x.n; }).slice(0, 3).map(function (e) { return e[0] + ' × ' + e[1]; }).join('、'),
      '服务后台启动、日志写文件，用 curl 轮询健康检查；启动前先 lsof -i :端口 看一眼占用；jshell 这类交互式工具留给自己用', 'service');
  }
  // 6) 超时 / 被杀（长驻服务已单独统计）
  var slow = cmds.filter(function (x) { return (x.code === 124 || x.code === 137 || x.code === 143) && svc.indexOf(x) < 0; });
  if (sum(slow, 'n') >= 3) add(slow.some(function (x) { return x.code === 137; }) ? 2 : 1, '环境', '大任务拆小一点，跑得更稳更快', '涉及 ' + fmt(sum(slow, 'n')) + ' 次长时间运行：' + codeList(slow),
    '大任务拆成小范围执行；遇到 137 可以留意内存（-Xmx 或并发数）；必要时调大工具超时');
  // 7) 网络 / 代理
  var curl = cmds.filter(function (x) { return x.prog === 'curl' || x.prog === 'wget'; });
  var net = curl.filter(function (x) { return [6, 7, 28, 35, 52, 56, 4, 5].indexOf(x.code) >= 0; });
  if (sum(net, 'n') >= 10 && sum(net, 'n') / Math.max(1, sum(curl, 'n')) >= 0.1) {
    var outage = 0; bucket(net, function (x) { return x.ts; }).forEach(function (l) { if (new Set(l.map(function (x) { return x.s; })).size >= 2) outage++; });
    add(outage ? 3 : 2, '环境', '理顺网络与代理设置，请求会更顺畅', '有 ' + fmt(sum(net, 'n')) + ' 次请求没连通' + (outage ? '（其中 ' + outage + ' 个时段同时出现）' : '') + '：' + codeList(net, 'curl'),
      '6 = DNS 解析失败，检查 VPN；35 = TLS 失败，检查代理的 HTTPS 解密，内网地址加入 NO_PROXY；7 = 连接被拒，先确认目标服务已启动、端口正确；28 = 超时，加 --max-time 并确认是否需要走代理', 'net');
  }
  // 8) 数据库客户端
  var db = cmds.filter(function (x) { return /^(mysql|psql|redis-cli|mongosh|sqlite3)$/.test(x.prog) && x.code !== 0 && x.code !== 127; });
  if (sum(db, 'n') >= 3) add(2, '环境', '准备一条只读查询通道，数据排查更省心', '数据库连接涉及 ' + fmt(sum(db, 'n')) + ' 次：' + codeList(db), '在 AGENTS.md 写明只读连接方式或项目自带的查询脚本，并确认测试库白名单与 VPN');
  // 9) GitHub CLI：区分登录问题与限流 / 查询问题
  var gh = cmds.filter(function (x) { return x.prog === 'gh'; }), ghN = sum(gh, 'n'), ghBad = sum(gh, function (x) { return x._c === 'fail' ? x.n : 0; });
  if (ghBad >= 10 && ghBad / ghN >= 0.2) {
    var subs = bucket(gh, function (x) { return x.name.split(' ')[1] || '(无子命令)'; }), authBad = false, parts = [];
    subs.forEach(function (l, sub) { var n = sum(l, 'n'), b = sum(l, function (x) { return x._c === 'fail' ? x.n : 0; }); if (b) parts.push([sub, b, n]); if (/^(auth|pr|issue|repo)$/.test(sub) && n >= 5 && b / n > 0.5) authBad = true; });
    parts.sort(function (a, b) { return b[1] - a[1]; });
    var autoShare = sum(gh.filter(function (x) { return autoSess.has(x.s) && x._c === 'fail'; }), 'n') / ghBad;
    add(authBad ? 3 : 2, '环境', authBad ? '检查一下 GitHub CLI 的登录状态，用起来会更顺' : '给 GitHub CLI 加上限速与缓存，自动化会更稳',
      parts.slice(0, 3).map(function (e) { return 'gh ' + e[0] + ' 成功 ' + (e[2] - e[1]) + ' / ' + e[2]; }).join('、') + (autoShare >= 0.7 ? '；主要来自自动化任务' : ''),
      authBad ? '运行 gh auth status，补充 token 的权限范围' : 'pr / issue 用得很顺，search / api 可以加 --limit、缓存结果、适当降低频率，避开限流', 'gh');
  }
  // 10) 自动化任务长期失败
  autoGroups.forEach(function (g) {
    var set = new Set(g.ss), l = cmds.filter(function (x) { return set.has(x.s); }), n = sum(l, 'n'), f = sum(l, function (x) { return x._c === 'fail' ? x.n : 0; });
    if (f >= 50 && f / n >= 0.2) add(3, '协作', '自动化任务「' + g.title.slice(0, 20) + '」还能再打磨一下', '已稳定运行 ' + g.ss.length + ' 次，命令成功 ' + fmt(n - f) + ' / ' + fmt(n) + ' 次',
      '固定凭证、结果做缓存、适当调低频率、遇到异常就提前结束，这个自动化会更省心也更省 Token', 'auto-' + g.title);
  });
  // 11) git 同步 / 非仓库目录 / 用法错误 / 路径猜错
  var gsync = cmds.filter(function (x) { return /^git (push|pull|fetch)$/.test(x.name); }), gsN = sum(gsync, 'n'), gsBad = sum(gsync, function (x) { return x.code !== 0 && x.code !== 130 ? x.n : 0; });
  if (gsBad >= 3 && gsBad / gsN >= 0.15) add(2, '环境', '同步前先 fetch + rebase，git 协作更顺滑', 'push / pull / fetch 成功 ' + (gsN - gsBad) + ' / ' + gsN + ' 次',
    'push 前先 git fetch && git rebase；检查 SSH key 或 credential helper；受保护分支改为提 PR');
  norepo.forEach(function (p) { add(1, '环境', '给「' + base(p) + '」补一个 git 仓库或说明，Agent 就不用再猜', '这个目录里 git 被调用了 ' + gitStat.get(p)[1] + ' 次', '执行 git init，或在 AGENTS.md 写明「本目录不是 git 仓库」'); });
  var usage = group(cmds.filter(function (x) { return (x.code === 2 || x.code === 129) && !PASSTHRU[x.prog]; }), function (x) { return x.prog; }, function (x) { return x.n; })
    .filter(function (e) { return e[1] >= 20 && e[1] / Math.max(1, sum(cmds.filter(function (x) { return x.prog === e[0]; }), 'n')) >= 0.01; });
  if (usage.length) add(1, '命令', '注明命令的版本差异，Agent 一次就能写对参数', usage.slice(0, 3).map(function (e) { return e[0] + ' × ' + e[1]; }).join('、'),
    '在 AGENTS.md 注明「macOS 自带 BSD sed / grep」，或安装 GNU 版本', 'usage');
  var reads = cmds.filter(function (x) { return /^(cat|sed|nl|head|tail|ls|rg|grep)$/.test(x.prog); });
  var miss = sum(reads.filter(function (x) { return (/^(cat|sed|nl|head|tail|ls)$/.test(x.prog) && (x.code === 1 || x.code === 2)) || (/^(rg|grep)$/.test(x.prog) && x.code === 2); }), 'n');
  if (sum(reads, 'n') >= 200 && miss / sum(reads, 'n') >= 0.05) add(1, '协作', '放一份目录索引，Agent 找文件会更准', '多仓库工作区里有 ' + fmt(miss) + ' 次读取需要重新定位（' + ps(miss / sum(reads, 'n') * 100) + '）',
    '在 AGENTS.md 放一份目录索引，约定先 rg --files 定位再读取', 'doc');
  // 12) 其余高失败程序（测试 / gh / curl / 数据库 / git 已单独处理）
  var covered = { gh: 1, curl: 1, wget: 1, mysql: 1, psql: 1, git: 1, 'redis-cli': 1, mongosh: 1 };
  bucket(cmds.filter(function (x) { return !covered[x.prog] && !TEST_RE.test(x.name) && !SERVICE_RE.test(x.name); }), function (x) { return x.prog; }).forEach(function (list, prog) {
    var n = sum(list, 'n'), f = sum(list, function (x) { return x._c === 'fail' ? x.n : 0; });
    if (f < 10 || f / n < 0.15) return;
    var bySess = group(list.filter(function (x) { return x._c === 'fail'; }), function (x) { return x.s; }, function (x) { return x.n; });
    var conc = sum(bySess.slice(0, 3), function (e) { return e[1]; }) / f;
    add(f / n >= 0.3 ? 2 : 1, '命令', '给 ' + prog + ' 写一份用法说明，成功率还能更高', '已成功 ' + fmt(n - f) + ' / ' + fmt(n) + ' 次' + (conc >= 0.4 ? '，需要摸索的集中在少数几个会话' : '') + '；常见退出码：' + codeList(list.filter(function (x) { return x._c === 'fail'; }), prog),
      conc >= 0.4 ? '回看那几个会话，把最终跑通的用法写进项目说明，下次就能直接复用' : (PROG_ADVICE[prog] || '把正确用法写进项目说明，Agent 下次就能一次到位'), 'prog-' + prog);
  });
  // 13) MCP / 其他工具失败
  bucket(mcp, function (c) { return String(c.name).split('::')[0]; }).forEach(function (l, srv) {
    var n = sum(l, function(c){return c.known == null ? c.n : c.known;}), e = sum(l, 'err'); if (e < 5 || e / n < 0.05) return;
    add(e / n >= 0.15 ? 3 : 2, '工具', '调优一下 MCP 服务 ' + srv + '，调用会更稳', '已成功调用 ' + fmt(n - e) + ' / ' + fmt(n) + ' 次',
      '检查该服务的配置、登录状态和版本，必要时重启；在提示词里说明它的最佳用法效果更好', 'mcp');
  });
  bucket(healthTools, function (c) { return c.name; }).forEach(function (l, nm) {
    var n = sum(l, function(c){return c.known == null ? c.n : c.known;}), e = sum(l, 'err'); if (e < 20 || e / n < 0.1) return;
    add(2, '工具', '让 ' + nm + ' 用得更顺手', '已成功 ' + fmt(n - e) + ' / ' + fmt(n) + ' 次',
      /edit|write|patch/i.test(nm) ? '让 Agent 修改前先重新读取文件，编辑一次就能对上' : '在提示词里补充参数说明与权限约定');
  });
  // 14) 协作方式：上下文膨胀、极短会话、同题重开、子代理轮询、Skill 反复加载
  var bloat = [], bloatCost = 0;
  bucket(hrows, function (r) { return r.s; }).forEach(function (list, s) {
    var hours = bucket(list, function (r) { return r.ts; }); if (hours.size < 3) return;
    var ks = Array.from(hours.keys()).sort(function (a, b) { return a - b; });
    var ctx = function (l) { var c = sum(l, 'calls'); return c ? sum(l, function (r) { return r.inp + r.cr + r.cw; }) / c : 0; };
    var first = ctx(hours.get(ks[0])), last = ctx(hours.get(ks[ks.length - 1]));
    if (last >= 150000 && first > 0 && last >= first * 2) { bloat.push([s, last]); bloatCost += sum(list, 'cost'); }
  });
  if (bloat.length >= 3) {
    var bs = cost ? bloatCost / cost : 0;
    add(bs >= 0.3 ? 3 : bs >= 0.15 ? 2 : 1, '成本', bloat.length + ' 个深度长会话，适时分段会更省更快', '这些会话占总费用 ' + ps(bs * 100) + '，后段每次调用的上下文达到 15 万 Token 以上',
      '阶段完成后 /compact 或带着进展摘要开新会话；大范围检索交给子代理，主会话保持轻快', 'bloat');
  }
  var tiny = 0, hs2 = 0;
  hSess.forEach(function (s) { var m = meta(s); if (/^(你好|nihao|hi|hello|你可以做什么)/i.test(titleOf(s))) return; hs2++; if ((sessCalls.get(s) || 0) <= 2 && m.end - m.start < 120000) tiny++; });
  if (hs2 >= 20 && tiny / hs2 >= 0.25) add(2, '协作', '把相关的小问题放进同一会话，缓存能帮你省更多', '有 ' + tiny + ' 个快速会话（占 ' + ps(tiny / hs2 * 100) + '）',
    '相关的小问题在同一会话里连续问，上下文和缓存都能复用');
  var reopen = 0, reopenEx = null;
  bucket(Array.from(hSess), function (s) { var t = titleOf(s); return t ? projOf(s) + '|' + t.slice(0, 40) : undefined; }).forEach(function (ss, k) {
    if (ss.length < 3) return; var st = ss.map(function (s) { return meta(s).start || 0; }).sort(function (a, b) { return a - b; });
    for (var i = 0; i + 2 < st.length; i++) if (st[i + 2] - st[i] <= 2 * DAY) { reopen++; if (!reopenEx || ss.length > reopenEx[1]) reopenEx = [k.split('|')[1], ss.length]; break; }
  });
  if (reopen) add(reopenEx[1] >= 5 ? 2 : 1, '协作', reopen + ' 个任务可以先写一份目标清单，一次说清更高效', '例如「' + reopenEx[0].slice(0, 20) + '」前后开了 ' + reopenEx[1] + ' 个会话',
    '开工前写清目标和完成标准，或在同一个会话里持续迭代');
  var spawn = sum(tools.filter(function (c) { return /spawn_agent$/.test(c.name); }), 'n'), waits = sum(tools.filter(function (c) { return /(wait_agent|^wait|list_agents)$/.test(c.name); }), 'n');
  if (spawn >= 3 && waits / spawn >= 5) add(waits / spawn >= 10 ? 2 : 1, '成本', '给子代理更完整的任务，等待次数还能再省', '共派出 ' + spawn + ' 个子代理，平均每个等待 ' + (waits / spawn).toFixed(1) + ' 次',
    '每次查看都是一轮模型调用：任务交代完整、拉长等待超时，就能少查几次');
  var reload = group(skills.filter(function (c) { return c.via === 2; }), function (c) { return c.s + '|' + c.name; }, function (c) { return c.n; }).filter(function (e) { return e[1] >= 6; });
  if (reload.length) add(reload[0][1] >= 15 ? 2 : 1, '协作', '精简常用 Skill，长会话里加载更轻快', reload[0][0].split('|')[1] + ' 在一个会话里被读取了 ' + reload[0][1] + ' 次，看得出它很好用',
    '给 Skill 瘦身、把细节拆到 references，长会话及时分段');
  // 15) 成本趋势（同一原因只扣一次分）
  var dayCost = new Map(); rows.forEach(function (r) { var o = dayCost.get(r.day) || [0, 0]; o[0] += r.cost; o[1] += r.tok; dayCost.set(r.day, o); });
  function win(from, n) { var c = 0, t = 0, act = 0, arr = []; for (var i = 0; i < n; i++) { var o = dayCost.get(dkey(from + i * DAY)); if (o) { c += o[0]; t += o[1]; if (o[0] > 0) { act++; arr.push(o[0]); } } } return { c: c, t: t, act: act, arr: arr }; }
  var recent = win(TODAY - 14 * DAY, 14), prior = win(TODAY - 42 * DAY, 28);
  if (recent.t && prior.t && prior.act >= 7) {
    var ratio = (recent.c / recent.t) / (prior.c / prior.t);
    if (ratio >= 1.5 && recent.c / 14 >= 100) {
      var mcNow = new Map(), mcOld = new Map();
      rows.forEach(function (r) { var t = dts(r.day); if (t >= TODAY - 14 * DAY && t < TODAY) mcNow.set(r.model, (mcNow.get(r.model) || 0) + r.cost); else if (t >= TODAY - 42 * DAY && t < TODAY - 14 * DAY) mcOld.set(r.model, (mcOld.get(r.model) || 0) + r.cost); });
      var drv = Array.from(mcNow.entries()).map(function (e) { return [e[0], e[1] / recent.c - (mcOld.get(e[0]) || 0) / prior.c]; }).sort(function (a, b) { return b[1] - a[1]; })[0];
      add(ratio >= 2 ? 3 : 2, '成本', (drv ? '近期大量用上了 ' + drv[0] + '，' : '近期换用了更高阶的模型，') + '按任务切换模型还能更省',
        '近 14 天 ' + money(recent.c / recent.t * 1e6) + ' / 百万 Token，此前 ' + money(prior.c / prior.t * 1e6),
        '日常编码交给原来的主力模型，把高阶模型留给架构设计、疑难排查和复杂重构；Codex 可以用 profile 或 /model 按任务切换', 'cost-trend');
    }
  }
  if (prior.act >= 14) {
    var med = quant(prior.arr, 0.5), spikes = [];
    if (med >= 50) for (var i = 0; i < 14; i++) { var dk = dkey(TODAY - (14 - i) * DAY), o = dayCost.get(dk); if (o && o[0] >= med * 3 && o[0] >= 300) spikes.push(dk.slice(5) + ' ' + money(o[0])); }
    if (spikes.length) add(spikes.length >= 2 ? 2 : 1, '成本', '近期有 ' + spikes.length + ' 天火力全开，花费是平时的 3 倍以上', spikes.slice(0, 4).join('、') + '（平时中位 ' + money(med) + '）',
      '可以回看那几天花费最高的会话和模型，心里有数，下次也能提前规划', 'cost-trend');
  }
  var ms = new Date(TODAY); ms.setDate(1); var passed = Math.round((TODAY - ms.getTime()) / DAY);
  var lastStart = new Date(ms.getTime()); lastStart.setMonth(lastStart.getMonth() - 1);
  if (passed >= 7) {
    var thisC = win(ms.getTime(), passed).c, lastC = win(lastStart.getTime(), Math.round((ms.getTime() - lastStart.getTime()) / DAY)).c;
    var dim0 = new Date(ms.getFullYear(), ms.getMonth() + 1, 0).getDate(), proj = thisC / passed * dim0;
    if (lastC >= 1000 && proj / lastC >= 1.3) add(proj / lastC >= 1.8 ? 3 : 2, '成本', '本月投入更大：预计 ' + money(proj) + '，是上月的 ' + (proj / lastC).toFixed(1) + ' 倍', '上月 ' + money(lastC) + '，本月已过 ' + passed + ' 天',
      '可以给自己设一条月度预算线，投入更有数', 'cost-trend');
  }
  if (avoid >= 100) add(1, '成本', '快速问答换成轻量模型，还能再省约 ' + money(avoid), smallFlag.size + ' 个 ≤ 5 次调用的小会话',
    '查命令、起标题、改文案这类事交给轻量模型，或配置一个轻量 profile');
  tm.forEach(function (o, k) { var tl = k.split('|'); if (SYS_MODEL.test(tl[1]) || o.cost < 200) return; var h0 = o.cr / Math.max(1, o.inp + o.cr + o.cw);
    if (h0 < 0.85) add(h0 < 0.7 ? 2 : 1, '成本', (L[tl[0]] || tl[0]) + ' / ' + tl[1] + ' 的缓存命中还能再提升（目前 ' + ps(h0 * 100) + '）', '该组合花费 ' + money(o.cost),
      '固定项目说明文件、同一会话里少切换模型，命中率会自然上来'); });
  if (opt.unpriced && opt.unpriced.length) add(1, '数据', '补充 ' + opt.unpriced.length + ' 个模型的单价，费用统计会更准', opt.unpriced.slice(0, 5).join('、'), '在 ~/.token-usage/pricing.json 补充单价即可');
  // 16) 作息与节奏（只看人发起的会话，语气克制）
  var nightNights = new Set();
  hSess.forEach(function (s) { var st = meta(s).start; if (!st || st < TODAY - 30 * DAY) return; var h = new Date(st).getHours(); if (h < 5) nightNights.add(dkey(st)); });
  if (nightNights.size >= 6) add(2, '作息', '最近 30 天有 ' + nightNights.size + ' 个夜晚还在推进新任务，辛苦了', '按 0–5 点新开的会话计，不算后台长任务',
    '不急的事可以先记下来明早再开，好好休息，第二天效率更高', 'night');
  if (hActive.length >= 20) {
    var mid = dts(hActive[Math.floor(hActive.length / 2)]);
    var nt = function (a) { var t = sum(a, 'tok'); return t ? sum(a.filter(function (r) { return r.h < 5; }), 'tok') / t : 0; };
    var n1 = nt(hrows.filter(function (r) { return dts(r.day) < mid; })), n2 = nt(hrows.filter(function (r) { return dts(r.day) >= mid; }));
    if (n2 >= 0.1 && n2 >= n1 * 1.8) add(1, '作息', '最近常常忙到深夜，辛苦了', '深夜用量占比从 ' + ps(n1 * 100) + ' 到 ' + ps(n2 * 100),
      '节点过后记得把作息调回来，长期状态会更好', 'night');
  }
  var longDays = 0; hDayHours.forEach(function (hs, d) { if (dts(d) >= TODAY - 30 * DAY && hs.size >= 16) longDays++; });
  if (longDays >= 3) add(1, '作息', '最近有 ' + longDays + ' 天从早忙到晚，感谢这份投入', '当天有 16 个以上小时有活动', '长任务交给 Agent 在后台跑，人可以离开屏幕歇一歇');
  var highRun = 0, hr = 0;
  for (var t1 = TODAY - 30 * DAY; t1 <= TODAY; t1 += DAY) { var v1 = hDay.get(dkey(t1)) || 0; hr = v1 >= p90Day && p90Day > 0 ? hr + 1 : 0; if (hr > highRun) highRun = hr; }
  if (highRun >= 2) add(2, '作息', '最近连续 ' + highRun + ' 天全力冲刺，状态很棒', '单日用量达到你自己的前 10% 水平', '冲刺之后安排一天放松，保持长期的好状态', 'rhythm');
  if (curNoRest >= 21) add(1, '作息', '已经连续投入 ' + curNoRest + ' 天，毅力惊人', '期间没有休息日', '保持节奏的同时，也给自己放一天真正的假', 'rhythm');
  var wk = 0; hDayHours.forEach(function (hs, d) { var t = dts(d), wd = new Date(t).getDay(); if (t >= TODAY - 56 * DAY && (wd === 0 || wd === 6) && hs.size >= 6) wk++; });
  if (wk >= 6) add(1, '作息', '最近 8 个周末有 ' + wk + ' 天也在投入，热情满满', '周末当天活跃 6 小时以上', '能分开的话，留一天完全不碰电脑，充充电');
  if (NT) issues.forEach(function (it) { if ((it.cat === '命令' || it.cat === '环境') && it.level > 1) it.level--; });  // 非技术岗位：工程类建议降一级
  issues.sort(function (a, b) { return b.level - a.level; });

  // ---------- 总分 = 维度加权 − 问题扣分（同一原因只扣一次；高 3 分、中 1 分，最多 15 分）
  var wsum = 0, ssum = 0;
  dims.forEach(function (d) { if (d.score !== null) { wsum += d.weight; ssum += d.weight * d.score; } });
  var baseScore = wsum ? Math.round(ssum / wsum) : 0;
  var gmax = new Map(); issues.forEach(function (it) { gmax.set(it.group, Math.max(gmax.get(it.group) || 0, it.level)); });
  var penalty = 0; gmax.forEach(function (lv) { penalty += lv === 3 ? 3 : lv === 2 ? 1 : 0; }); penalty = Math.min(15, penalty);
  var score = Math.max(0, baseScore - penalty);
  var grade = score >= 90 ? 'S' : score >= 80 ? 'A' : score >= 70 ? 'B' : score >= 60 ? 'C' : 'D';
  var verdict = { S: '登峰造极', A: '炉火纯青', B: '得心应手', C: '渐入佳境', D: '潜力无限' }[grade];

  // ---------- 成就徽章（铜 / 银 / 金 / 炫彩）
  var TIER = ['待点亮', '铜', '银', '金', '炫彩'];
  var badges = [];
  function badge(id, name, icon, desc, value, tier, next, fun) { badges.push({ id: id, name: name, icon: icon, desc: desc, value: value, tier: tier, tierName: TIER[tier], next: next, fun: !!fun }); }
  // 单指标：返回 [档位, 下一档提示, 进度]
  function tierOf(v, th, unit, fmtv) {
    var t = 0; for (var i = 0; i < th.length; i++) if (v >= th[i]) t = i + 1;
    if (t >= 4) return [4, '已达最高档', 1];
    var need = th[t], prevT = t ? th[t - 1] : 0, f = fmtv || fmt;
    return [t, '距' + TIER[t + 1] + '还差 ' + f(need - v) + (unit || ''), clamp((v - prevT) / (need - prevT), 0, 1)];
  }
  function tierMulti(conds) {  // conds[i] 为达到第 i+1 档的布尔值与提示
    var t = 0; for (var i = 0; i < conds.length; i++) if (conds[i][0]) t = i + 1; else break;
    return [t, t >= 4 ? '已达最高档' : '升' + TIER[t + 1] + '：' + conds[t][1], t >= 4 ? 1 : conds[t][2] || 0];
  }
  var r;
  r = tierOf(tok, [5e8, 3e9, 6e9, 1.2e10], ' Token'); badge('token_whale', 'Token 巨鲸', '🐋', '累计喂给 AI 的 Token 总量', fmt(tok) + ' Token', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var projSess = group(Array.from(sessKeys), function (s) { return projOf(s) || undefined; }), topPS = projSess[0] || ['', 0];
  var topPT = topPS[0] ? sum(rows.filter(function (x) { return x.proj === topPS[0]; }), 'tok') : 0;
  r = tierMulti([[topPS[1] >= 30, '单项目 30 个会话', topPS[1] / 30], [topPS[1] >= 200 && topPT >= 5e8, '单项目 200 个会话且 5 亿 Token', Math.min(topPS[1] / 200, topPT / 5e8)],
    [topPS[1] >= 500 && topPT >= 3e9, '单项目 500 个会话且 30 亿 Token', Math.min(topPS[1] / 500, topPT / 3e9)], [topPS[1] >= 1000 && topPT >= 1e10, '单项目 1000 个会话且 100 亿 Token', Math.min(topPS[1] / 1000, topPT / 1e10)]]);
  badge('deep_diver', '一井到底', '⛏️', '在同一个项目里扎得最深', topPS[0] ? base(topPS[0]) + '：' + topPS[1] + ' 个会话 · ' + fmt(topPT) : '暂无', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var allActive = new Set(rows.filter(function (x) { return x.calls > 0; }).map(function (x) { return x.day; })).size;
  r = tierOf(allActive, [30, 60, 90, 130], ' 天'); badge('active_days', '全勤打卡', '📅', '累计有多少天在用 AI 写代码', allActive + ' 天', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  r = tierOf(best, [7, 14, 30, 60], ' 天'); badge('daily_streak', '连更不断', '🔥', '最长连续多少天没断（已排除自动化任务）', best + ' 天', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  r = tierMulti([[hit >= 70, '命中率 70%', hit / 70], [hit >= 85 && tok >= 1e8, '命中率 85% 且累计 1 亿 Token', hit / 85], [hit >= 92 && tok >= 1e9, '命中率 92% 且累计 10 亿 Token', hit / 92], [hit >= 96 && tok >= 5e9, '命中率 96% 且累计 50 亿 Token', hit / 96]]);
  badge('cache_master', '缓存炼金', '⚡', '上下文复用得好，花钱少', '命中 ' + ps(hit), r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var sk = skillList.length, skN = sum(skills, 'n');
  r = tierMulti([[sk >= 10, '用过 10 种 Skill', sk / 10], [sk >= 20 && skN >= 200, '20 种且 200 次', Math.min(sk / 20, skN / 200)], [sk >= 50 && skN >= 1000, '50 种且 1000 次', Math.min(sk / 50, skN / 1000)], [sk >= 80 && skN >= 2000, '80 种且 2000 次', Math.min(sk / 80, skN / 2000)]]);
  badge('skill_collector', '技能图鉴', '🧩', '用过多少种 Skill、用了多少次', sk + ' 种 · ' + fmt(skN) + ' 次', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var toolCalls = group(rows, function (x) { return x.tool; }, function (x) { return x.calls; });
  var tSess = function (t) { var s0 = new Set(); rows.forEach(function (x) { if (x.tool === t) s0.add(x.s); }); return s0.size; };
  var t20 = toolCalls.filter(function (e) { return e[1] >= 20; }).length, t100 = toolCalls.filter(function (e) { return e[1] >= 100 && tSess(e[0]) >= 3; }).length;
  r = tierMulti([[t20 >= 2, '2 个工具各用 20 次', t20 / 2], [t20 >= 4, '4 个工具', t20 / 4], [t20 >= 6, '6 个工具', t20 / 6], [t20 >= 8, '8 个工具各用 20 次', t20 / 8]]);
  badge('tool_hopper', '六边形战士', '🔀', '认真用过几个本地 AI 编码工具', t20 + ' 个工具', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var mSerious = byModel.filter(function (e) { return e[1] >= 1e7; }).length;
  r = tierOf(mSerious, [3, 6, 10, 15], ' 个模型'); badge('model_sommelier', '模型品鉴师', '🍷', '认真用过（≥ 1000 万 Token）的模型数', mSerious + ' 个', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  r = tierOf(cmdN, [5000, 1.5e4, 3e4, 8e4], ' 条'); badge('terminal_ninja', '终端忍者', '🥷', 'AI 替你执行了多少条命令', fmt(cmdN) + ' 条', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var mKnown = sum(mcp,function(c){return c.known == null ? c.n : c.known;}), mRate = mKnown ? mcpErr / mKnown : 1, srvN = servers.length;
  r = tierMulti([[srvN >= 2 && mcpN >= 200, '2 个服务且 200 次', Math.min(srvN / 2, mcpN / 200)], [srvN >= 5 && mcpN >= 1000, '5 个服务且 1000 次', Math.min(srvN / 5, mcpN / 1000)],
    [srvN >= 10 && mcpN >= 3000 && mRate <= 0.08, '10 个服务、3000 次且成功率 ≥ 92%', Math.min(srvN / 10, mcpN / 3000, mRate ? 0.08 / mRate : 1)],
    [srvN >= 20 && mcpN >= 1e4 && mRate <= 0.04, '20 个服务、1 万次且成功率 ≥ 96%（当前 ' + ps(100 - mRate * 100) + '）', Math.min(srvN / 20, mcpN / 1e4, mRate ? 0.04 / mRate : 1)]]);
  badge('mcp_conductor', '插头指挥家', '🔌', '接了多少 MCP 服务、调了多少次、稳不稳', srvN + ' 个服务 · ' + fmt(mcpN) + ' 次 · 已知结果成功率 ' + (mKnown ? ps(100 - mRate * 100) : '未知'), r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var commits = sum(cmds.filter(function (x) { return x.name === 'git commit' && x.code === 0; }), 'n');
  r = tierOf(commits, [50, 200, 600, 1500], ' 次'); badge('commit_crafter', '提交狂魔', '📦', 'AI 帮你成功提交了多少次', commits + ' 次', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var sessTok = group(rows, function (x) { return x.s; }, function (x) { return x.tok; }), mara = sessTok.filter(function (e) { return e[1] >= 1e8; }).length;
  r = tierOf(mara, [2, 8, 15, 20], ' 场'); badge('marathon', '会话马拉松', '🏃', '单个会话超过 1 亿 Token 算一场马拉松', mara + ' 场', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var sr = cmdRate * 100;
  r = tierMulti([[sr >= 85 && cmdSample >= 1000, '成功率 85%（样本 ≥ 1000）', sr / 85], [sr >= 90 && cmdSample >= 5000, '成功率 90%（样本 ≥ 5000）', sr / 90],
    [sr >= 93 && cmdSample >= 2e4, '成功率 93%（样本 ≥ 2 万）', sr / 93], [sr >= 96 && cmdSample >= 5e4, '成功率 96%（样本 ≥ 5 万，当前 ' + ps(sr) + '）', sr / 96]]);
  badge('steady_hand', '稳如老狗', '🎯', '命令一次跑对的比例', '成功率 ' + ps(sr) + ' · 样本 ' + fmt(cmdSample), r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var bt = cmds.filter(function (x) { return TEST_RE.test(x.name) && x.code !== 130; }), btN = sum(bt, 'n'), btOk = sum(bt, function (x) { return x.code === 0 ? x.n : 0; }), btR = btN ? btOk / btN * 100 : 0;
  r = tierMulti([[btR >= 55 && btN >= 100, '通过率 55%（样本 ≥ 100）', btR / 55], [btR >= 62 && btN >= 500, '通过率 62%（样本 ≥ 500）', btR / 62],
    [btR >= 70 && btN >= 2000, '通过率 70%（样本 ≥ 2000，当前 ' + ps(btR) + '）', btR / 70], [btR >= 80 && btN >= 5000, '通过率 80%（样本 ≥ 5000）', btR / 80]]);
  badge('green_build', '一路绿灯', '🚦', '构建和测试命令的通过率', '通过率 ' + ps(btR) + ' · ' + fmt(btN) + ' 次', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var agents = sum(tools.filter(function (c) { return /(spawn_agent|^Agent|^Task|^task)$/.test(c.name); }), 'n');
  r = tierOf(agents, [50, 200, 400, 1000], ' 次'); badge('hive_mind', '影分身术', '🌀', '派出子 Agent 并行干活的次数', agents + ' 次', r[0], r[1]); badges[badges.length - 1].progress = r[2];
  var nightT = sum(rows.filter(function (x) { return x.h < 5; }), 'tok'), nightS = tok ? nightT / tok * 100 : 0;
  r = nightT >= 1e7 ? tierOf(nightS, [5, 12, 20, 30], '%', function (v) { return v.toFixed(1); }) : [0, '深夜累计达到 1000 万 Token 后解锁', nightT / 1e7];
  badge('night_owl', '夜猫子', '🦉', '深夜（0–5 点）写代码的习惯', '深夜占 ' + ps(nightS), r[0], r[1], true); badges[badges.length - 1].progress = r[2];
  var earlyT = sum(rows.filter(function (x) { return x.h >= 5 && x.h < 9; }), 'tok'), earlyS = tok ? earlyT / tok * 100 : 0;
  r = earlyT >= 5e6 ? tierOf(earlyS, [3, 8, 15, 25], '%', function (v) { return v.toFixed(1); }) : [0, '清晨累计达到 500 万 Token 后解锁', earlyT / 5e6];
  badge('early_bird', '早起鸟', '🐦', '清晨（5–9 点）写代码的习惯', '清晨占 ' + ps(earlyS), r[0], r[1], true); badges[badges.length - 1].progress = r[2];
  var lightT = sum(rows.filter(function (x) { return /luna|terra|mini|haiku|flash|nano|lite/i.test(x.model); }), 'tok'), lightS = tok ? lightT / tok * 100 : 0;
  r = tok >= 1e8 ? tierOf(lightS, [5, 10, 20, 35], '%', function (v) { return v.toFixed(1); }) : [0, '累计 1 亿 Token 后解锁', tok / 1e8];
  badge('frugal_mix', '精算小钱包', '🧮', '把简单活交给便宜的轻量模型', '轻量模型占 ' + ps(lightS), r[0], r[1]); badges[badges.length - 1].progress = r[2];
  // ---------- 扩展徽章（单指标四档，附解锁日期）
  function dayMap(list, df, vf) { var m = new Map(); list.forEach(function (x) { var d = df(x); m.set(d, (m.get(d) || 0) + vf(x)); }); return m; }
  function unlockDate(dm, th, tier) {
    if (!tier || !dm) return null;
    var need = th[tier - 1], acc = 0, days = Array.from(dm.keys()).sort();
    for (var i = 0; i < days.length; i++) { acc += dm.get(days[i]); if (acc >= need) return days[i]; }
    return null;
  }
  function single(id, name, icon, desc, v, th, unit, valueText, series, dm, fun, fmtv) {
    var r0 = tierOf(v, th, unit, fmtv);
    badge(id, name, icon, desc, valueText, r0[0], r0[1], fun);
    var b = badges[badges.length - 1]; b.progress = r0[2]; b.series = series; b.unlocked = unlockDate(dm, th, r0[0]);
  }
  function setMeta(id, series, dm, th) { badges.forEach(function (b) { if (b.id === id) { b.series = series; if (dm) b.unlocked = unlockDate(dm, th, b.tier); } }); }
  var tokDay = dayMap(rows, function (x) { return x.day; }, function (x) { return x.tok; });
  var actDay = new Map(); rows.forEach(function (x) { if (x.calls > 0) actDay.set(x.day, 1); });
  var cmdDay = dayMap(cmds, function (x) { return dkey(x.ts); }, function (x) { return x.n; });
  var spawnList = tools.filter(function (c) { return /(spawn_agent|^Agent|^Task|^task)$/.test(c.name); });
  setMeta('token_whale', '规模', tokDay, [5e8, 3e9, 6e9, 1.2e10]);
  setMeta('marathon', '规模'); setMeta('deep_diver', '探索');
  setMeta('active_days', '坚持', actDay, [30, 60, 90, 130]); setMeta('daily_streak', '坚持');
  setMeta('cache_master', '效率'); setMeta('frugal_mix', '效率');
  ['skill_collector', 'tool_hopper', 'model_sommelier', 'mcp_conductor'].forEach(function (id) { setMeta(id, '生态'); });
  setMeta('hive_mind', '生态', dayMap(spawnList, function (c) { return dkey(c.ts); }, function (c) { return c.n; }), [50, 200, 400, 1000]);
  setMeta('terminal_ninja', '精通', cmdDay, [5000, 1.5e4, 3e4, 8e4]);
  setMeta('commit_crafter', '精通', dayMap(cmds.filter(function (x) { return x.name === 'git commit' && x.code === 0; }), function (x) { return dkey(x.ts); }, function (x) { return x.n; }), [50, 200, 600, 1500]);
  setMeta('steady_hand', '精通'); setMeta('green_build', '精通');
  setMeta('night_owl', '趣味'); setMeta('early_bird', '趣味');
  var outT = sum(rows, 'out'), reasT = sum(rows, function (x) { return x.reas || 0; });
  single('output_master', '妙笔生花', '✍️', 'AI 为你写下的输出 Token（含推理）', outT, [1e7, 3e7, 5e7, 1.5e8], ' Token', fmt(outT) + ' Token', '规模', dayMap(rows, function (x) { return x.day; }, function (x) { return x.out; }));
  single('deep_thinker', '深思熟虑', '🧠', '模型为你做的推理 Token', reasT, [5e6, 1e7, 3e7, 1e8], ' Token', fmt(reasT) + ' Token', '规模', dayMap(rows, function (x) { return x.day; }, function (x) { return x.reas || 0; }));
  var peakDay = Array.from(tokDay.entries()).sort(function (a, b) { return b[1] - a[1]; })[0] || ['', 0];
  single('peak_day', '火力全开', '🌋', '单日最高 Token 用量', peakDay[1], [5e7, 2e8, 4e8, 7e8], ' Token', fmt(peakDay[1]) + (peakDay[0] ? '（' + peakDay[0].slice(5) + '）' : ''), '规模');
  var weeks = new Set(); actDay.forEach(function (v, d) { var t = new Date(dts(d)); t.setDate(t.getDate() - ((t.getDay() + 6) % 7)); weeks.add(dkey(t.getTime())); });
  single('week_regular', '周周不落', '🗓️', '有使用记录的周数', weeks.size, [6, 10, 15, 22], ' 周', weeks.size + ' 周', '坚持');
  single('session_collector', '会话收藏家', '🗂️', '你亲自发起的会话数（已排除子代理与自动化）', hSess.size, [100, 300, 700, 1000], ' 个', fmt(hSess.size) + ' 个会话', '坚持',
    dayMap(Array.from(hSess), function (x) { return dkey(meta(x).start || 0); }, function () { return 1; }));
  var testL = cmds.filter(function (x) { return TEST_RE.test(x.name); }), testN = sum(testL, 'n');
  single('test_runner', '测试狂人', '🧪', '构建与测试命令的运行次数', testN, [200, 800, 2000, 5000], ' 次', fmt(testN) + ' 次', '精通', dayMap(testL, function (x) { return dkey(x.ts); }, function (x) { return x.n; }));
  var gitL = cmds.filter(function (x) { return x.prog === 'git'; }), gitN = sum(gitL, 'n');
  single('git_master', 'Git 大师', '🌿', 'git 命令的运行次数', gitN, [1000, 3000, 6000, 12000], ' 次', fmt(gitN) + ' 次', '精通', dayMap(gitL, function (x) { return dkey(x.ts); }, function (x) { return x.n; }));
  var STACKS = { Java: /^(mvn|mvnw|gradle|gradlew|java|javac|jshell)$/, 'JS / TS': /^(npm|npx|pnpm|yarn|node|bun|deno|tsc|vitest|jest)$/, Python: /^(python|python3|pip|pip3|uv|uvx|pytest|poetry)$/,
    Go: /^go$/, Rust: /^(cargo|rustc|rustup)$/, '容器': /^(docker|docker-compose|podman|kubectl|helm)$/, '数据库': /^(mysql|psql|redis-cli|sqlite3|mongosh)$/, Swift: /^(swift|xcodebuild)$/, '.NET': /^dotnet$/, Ruby: /^(ruby|gem|bundle)$/, PHP: /^(php|composer)$/ };
  var stacks = Object.keys(STACKS).filter(function (k) { return sum(cmds.filter(function (x) { return STACKS[k].test(x.prog); }), 'n') >= 20; });
  single('polyglot', '多栈工匠', '🌐', '实际用过的技术栈（按命令识别，每个 ≥ 20 次）', stacks.length, [2, 3, 5, 7], ' 个', stacks.join(' / ') || '暂无', '精通');
  var mcpTools = new Set(mcp.map(function (c) { return c.name; })).size;
  single('mcp_explorer', 'MCP 探索者', '🧭', '调用过的不同 MCP 工具数', mcpTools, [10, 30, 60, 80], ' 个', mcpTools + ' 个工具', '生态');
  single('model_taster', '模型尝鲜家', '🍭', '用过的不同模型数', byModel.length, [5, 12, 25, 40], ' 个', byModel.length + ' 个模型', '生态');
  var projSess3 = group(Array.from(hSess), function (x) { return projOf(x) || undefined; }).filter(function (e) { return e[1] >= 3; }).length;
  single('project_explorer', '项目探险家', '🗺️', '投入过的项目数（每个 ≥ 3 个会话）', projSess3, [3, 8, 15, 30], ' 个', projSess3 + ' 个项目', '探索');
  var deepS = Array.from(sessCalls.values()).filter(function (v) { return v >= 300; }).length;
  single('deep_session', '深度会话', '🏗️', '单个会话 ≥ 300 次模型调用的深度协作', deepS, [5, 20, 40, 60], ' 场', deepS + ' 场', '探索');
  var toolDays = new Map(); rows.forEach(function (x) { var o = toolDays.get(x.day) || new Set(); o.add(x.tool); toolDays.set(x.day, o); });
  var multiDays = 0; toolDays.forEach(function (o) { if (o.size >= 3) multiDays++; });
  single('multi_tool_day', '多线并进', '🎛️', '同一天用了 3 个以上 AI 工具的天数', multiDays, [3, 10, 20, 50], ' 天', multiDays + ' 天', '生态');
  var wkT = sum(rows.filter(function (x) { var d = new Date(dts(x.day)).getDay(); return d === 0 || d === 6; }), 'tok'), wkS = tok ? wkT / tok * 100 : 0;
  single('weekend_warrior', '周末战士', '🏖️', '周末用量占比（趣味）', wkS, [10, 20, 30, 40], '%', '周末占 ' + ps(wkS), '趣味', null, true, function (v) { return v.toFixed(1); });
  badges.forEach(function (b) { b.progress = clamp(b.progress || 0, 0, 1); if (!b.series) b.series = b.fun ? '趣味' : '其他'; });
  // 技术向徽章：非技术岗位归入「技术选修」，点亮了同样计入等级
  var TECH_B = { terminal_ninja: 1, commit_crafter: 1, steady_hand: 1, green_build: 1, test_runner: 1, git_master: 1, polyglot: 1 };
  badges.forEach(function (b) { if (TECH_B[b.id]) { b.track = 'tech'; if (NT) b.series = '技术选修'; } });
  var bsum = { 4: 0, 3: 0, 2: 0, 1: 0, 0: 0 }; badges.forEach(function (b) { bsum[b.tier]++; });
  // ---------- 等级与经验值：铜 10 / 银 25 / 金 50 / 炫彩 100
  function levelOf(list) {
    var PTS = [0, 10, 25, 50, 100], xp = 0; list.forEach(function (b) { xp += PTS[b.tier] || 0; });
    var lv = 1; while (15 * (lv + 1) * lv <= xp) lv++;
    var cur = 15 * lv * (lv - 1), next = 15 * (lv + 1) * lv;
    var RANKS = [[13, '传奇'], [11, '宗师'], [9, '大师'], [7, '专家'], [5, '工匠'], [3, '学徒'], [1, '见习生']];
    var rank = RANKS.filter(function (r0) { return lv >= r0[0]; })[0][1];
    return { level: lv, rank: rank, xp: xp, cur: cur, next: next, progress: (xp - cur) / (next - cur) };
  }
  var levelInfo = levelOf(badges);
  // ---------- 本周挑战（周一起）
  var wkStart = TODAY - ((new Date(TODAY).getDay() + 6) % 7) * DAY;
  var wRows = rows.filter(function (x) { return dts(x.day) >= wkStart; }), wCmds = cmds.filter(function (x) { return x.ts >= wkStart; }), wCalls = calls.filter(function (x) { return x.ts >= wkStart; });
  var wDays = new Set(wRows.map(function (x) { return x.day; })).size;
  var wSess = new Set(wRows.filter(function (x) { return hs0.has(x.s); }).map(function (x) { return x.s; })).size;
  var wSample = sum(wCmds, function (x) { return x._c === 'ok' || x._c === 'benign' || x._c === 'fail' ? x.n : 0; }), wFail = sum(wCmds, function (x) { return x._c === 'fail' ? x.n : 0; });
  var wRate = wSample ? 1 - wFail / wSample : 0, wSkills = new Set(wCalls.filter(function (c) { return c.kind === 2; }).map(function (c) { return c.name; })).size;
  var wSpawn = sum(wCalls.filter(function (c) { return c.kind === 0 && /(spawn_agent|^Agent|^Task|^task)$/.test(c.name); }), 'n');
  var wIn = sum(wRows, 'inp') + sum(wRows, 'cr') + sum(wRows, 'cw'), wHit = wIn ? sum(wRows, 'cr') / wIn : 0;
  var challenges = [
    { icon: '📅', name: '本周活跃 5 天', value: wDays + ' / 5 天', progress: Math.min(1, wDays / 5) },
    NT ? { icon: '🗂️', name: '发起 10 个会话', value: wSess + ' / 10 个', progress: Math.min(1, wSess / 10) }
      : { icon: '🎯', name: '命令成功率达到 95%', value: wSample >= 50 ? ps(wRate * 100) : '已执行 ' + wSample + ' / 50 条', progress: wSample >= 50 ? Math.min(1, wRate / 0.95) : wSample / 50 * 0.5 },
    { icon: '🧩', name: '用到 5 种不同 Skill', value: wSkills + ' / 5 种', progress: Math.min(1, wSkills / 5) },
    { icon: '🌀', name: '派出 10 次子代理', value: wSpawn + ' / 10 次', progress: Math.min(1, wSpawn / 10) },
    { icon: '⚡', name: '缓存命中达到 95%', value: wIn ? ps(wHit * 100) : '本周暂无数据', progress: wIn ? Math.min(1, wHit / 0.95) : 0 },
  ];
  challenges.forEach(function (c) { c.done = c.progress >= 1; });

  // ---------- 画像标签
  // 锐评信号（roastSignals）复用上面规则的同一份中间结果，保证与建议里的数字一致
  // 会话时长取首末记录间隔；超过 24 小时多为隔天续用同一会话，不计入时长类信号
  var hRecent = 0, longest = 0, marathon = 0, resumed = 0;
  hSess.forEach(function (s) { var m0 = meta(s), st = m0.start; if (st && st >= TODAY - 30 * DAY) hRecent++; if (st && m0.end > st) { var mi = Math.round((m0.end - st) / 60000); if (mi > 1440) { resumed++; return; } if (mi > longest) longest = mi; if (mi >= 180) marathon++; } });
  var signals = { nightShare: tok ? nightT / tok : 0, nightTok: nightT, nightNights30d: nightNights.size, humanSessions30d: hRecent, humanSessions: hSess.size,
    weekendShare: tok ? wkT / tok : 0, retryLoops: loops.length, retryTop: group(loops, function (e) { return e[0]; }, function () { return 1; }).slice(0, 3),
    repeatFail: pcTop.length, repeatFailTop: pcTop.slice(0, 3).map(function (e) { return [e[0].split('|').slice(1).join('|'), e[1]]; }),
    longestSessionMinutes: longest, marathonCount: marathon, resumedSessions: resumed, cmdN: cmdN };
  var tags = [];
  if (byTool.length && byTool[0][1] / tok > 0.6) tags.push((L[byTool[0][0]] || byTool[0][0]) + ' 重度用户');
  if (byTool.length >= 4) tags.push('多工具玩家');
  if (tok >= 1e10) tags.push('百亿 Token 俱乐部'); else if (tok >= 1e9) tags.push('十亿 Token 俱乐部');
  if (cmdN > 0 && cmdN / Math.max(1, allCallN) > 0.3) tags.push('终端派');
  if (mcpN >= 1000 || mcpN / Math.max(1, allCallN) > 0.08) tags.push('MCP 玩家');
  if (coverage >= 0.2) tags.push('Skill 达人');
  if (agents >= 100) tags.push('并行指挥官');
  if (nightS > 20) tags.push('夜猫子');
  if (best >= 14) tags.push('连续 ' + best + ' 天打卡');
  if (hit >= 90) tags.push('缓存高手');
  if (!tags.length) tags.push('AI 编码新星');
  var title = tags.slice(0, 2).join(' · ');

  // ---------- 亮点与感谢
  var hl = [];
  if (tok) hl.push({ icon: '✦', text: '累计使用约 ' + fmt(tok) + ' Token，大约相当于 ' + fmt(tok / 1e6) + ' 部《红楼梦》的篇幅；预估花费 ' + money(cost) + '。' });
  // 项目长跑：按活跃天数排（比 Token 更有温度），排除 home 目录与自动化目录
  var autoProj = new Set(); autoGroups.forEach(function (g) { g.ss.forEach(function (s) { autoProj.add(projOf(s)); }); });
  var projDays = new Map();
  hrows.forEach(function (r0) { if (!r0.proj || autoProj.has(r0.proj) || /^(\/Users|\/home|C:\\Users)[\\/][^\\/]+$/.test(r0.proj)) return; var o = projDays.get(r0.proj) || { days: new Set(), ss: new Set(), first: r0.day, last: r0.day }; o.days.add(r0.day); o.ss.add(r0.s); if (r0.day < o.first) o.first = r0.day; if (r0.day > o.last) o.last = r0.day; projDays.set(r0.proj, o); });
  var pd = Array.from(projDays.entries()).sort(function (a, b) { return b[1].days.size - a[1].days.size; });
  if (pd.length) { var p0 = pd[0]; hl.push({ icon: '♥', text: '感谢你在「' + base(p0[0]) + '」上坚持了 ' + p0[1].days.size + ' 天（' + p0[1].first.slice(5) + ' 至 ' + p0[1].last.slice(5) + '），' + p0[1].ss.size + ' 个会话一步步推进，辛苦了！' }); }
  if (byProj.length && tok && byProj[0][1] / tok >= 0.6) hl.push({ icon: '◎', text: '精力很集中：' + ps(pct(byProj[0][1], tok)) + ' 的用量投入在「' + base(byProj[0][0]) + '」。' });
  var wrap = pd.filter(function (e) { return e[1].days.size >= 10 && dts(e[1].last) <= TODAY - 21 * DAY; });
  if (wrap.length) hl.push({ icon: '✓', text: '「' + base(wrap[0][0]) + '」阶段性告一段落：前后投入 ' + wrap[0][1].days.size + ' 天，这段工作辛苦了！' });
  var fresh = pd.filter(function (e) { return dts(e[1].first) >= TODAY - 30 * DAY && e[1].days.size >= 3; });
  if (fresh.length) hl.push({ icon: '✧', text: '最近开始了新项目「' + base(fresh[0][0]) + '」，已经推进了 ' + fresh[0][1].days.size + ' 天，祝顺利！' });
  if (byTool.length) hl.push({ icon: '◆', text: (L[byTool[0][0]] || byTool[0][0]) + ' 承担了 ' + ps(pct(byTool[0][1], tok)) + ' 的用量；最常用模型是 ' + byModel[0][0] + '（' + ps(pct(byModel[0][1], tok)) + '）。' });
  if (hActive.length >= 14) {
    var half = Math.floor(hActive.length / 2), a1 = 0, a2 = 0;
    hActive.forEach(function (d, i) { if (i < half) a1 += hDay.get(d); else a2 += hDay.get(d); });
    if (a1 && a2 / a1 >= 1.5) hl.push({ icon: '↗', text: '后半程的投入是前半程的 ' + (a2 / a1).toFixed(1) + ' 倍，状态在上升。' });
  }
  if (activeRatio >= 0.7 && hadRest) hl.push({ icon: '♪', text: '过去 ' + span + ' 天里有 ' + hActive.length + ' 天在用，中间也有休息，稳定的节奏最难得。' });
  var peaks = Array.from(hDay.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 5), recov = 0;
  peaks.forEach(function (e) { var nx = hDay.get(dkey(dts(e[0]) + DAY)) || 0; if (nx < e[1] * 0.4) recov++; });
  if (recov >= 3) hl.push({ icon: '☕', text: '高强度之后懂得停一停：' + recov + ' 次峰值日后的第二天主动放慢了节奏。' });
  if (peaks.length) hl.push({ icon: '▲', text: '单日峰值出现在 ' + peaks[0][0] + '，当天用了 ' + fmt(peaks[0][1]) + ' Token。' });
  var hrs = group(hrows, function (r0) { return r0.h; }, function (r0) { return r0.tok; }).sort(function (a, b) { return a[0] - b[0]; });
  if (hrs.length) { var ht = sum(hrs, function (e) { return e[1]; }), acc = 0, lo = null, hi = null; hrs.forEach(function (e) { acc += e[1]; if (lo === null && acc >= ht * 0.1) lo = e[0]; if (hi === null && acc >= ht * 0.9) hi = e[0]; });
    hl.push({ icon: '◷', text: '主要在 ' + lo + '–' + (hi + 1) + ' 点之间工作（覆盖 80% 的用量）。' }); }
  if (coverage >= 0.2) hl.push({ icon: '✎', text: '善用 Skill：' + ps(coverage * 100) + ' 的会话用到了 Skill，最常用的是 ' + skillList.slice(0, 3).map(function (e) { return e[0]; }).join('、') + '，Agent 不必每次重新摸索。' });
  var subSess = new Set(); tools.forEach(function (c) { if (/(spawn_agent|^Agent|^Task)$/.test(c.name)) subSess.add(c.s); });
  if (subSess.size >= 10) hl.push({ icon: '⌘', text: '会拆任务：' + subSess.size + ' 个会话派出了子代理并行干活，这是高阶用法。' });
  if (autoGroups.length) hl.push({ icon: '⟳', text: '把 ' + autoGroups.length + ' 个例行任务交给了自动化（如「' + autoGroups[0].title.slice(0, 16) + '」，' + autoGroups[0].ss.length + ' 次）。' });
  if (hit >= 85) hl.push({ icon: '⚡', text: '缓存命中率 ' + ps(hit) + '，大部分上下文复用了缓存，费用比不用缓存低很多。' });

  // ---------- AI 协作素养（参考 Anthropic AI Fluency 4D：委派 / 描述 / 判断 / 尽责），只做粗估，Agent 会结合会话内容细化
  var shortSess = 0; hSess.forEach(function (s) { if ((sessCalls.get(s) || 0) <= 2) shortSess++; });
  var shortShare = hSess.size ? shortSess / hSess.size : 0;
  var intN = sum(cmds, function (x) { return x.code === 130 ? x.n : 0; });
  var sessWith = function (list) { var o = new Set(); list.forEach(function (x) { if (hSess.has(x.s)) o.add(x.s); }); return hSess.size ? o.size / hSess.size : 0; };
  var testShare = sessWith(testL), commitShare = sessWith(cmds.filter(function (x) { return x.name === 'git commit' && x.code === 0; }));
  var fluency = [
    { key: 'delegation', name: '委派', score: Math.round(clamp(30 + coverage * 60 + Math.min(15, subSess.size / 6) + (autoGroups.length ? 5 : 0), 0, 100)),
      signal: 'Skill 覆盖 ' + ps(coverage * 100) + ' 的会话 · ' + subSess.size + ' 个会话派出子代理 · ' + autoGroups.length + ' 个自动化任务', desc: '把合适的事交给 AI：拆任务、用 Skill、派子代理、交给自动化' },
    { key: 'description', name: '描述', score: Math.round(lin(shortShare, 0.4, 40, 0.05, 100)),
      signal: ps(shortShare * 100) + ' 的会话在 2 次调用内结束', desc: '把需求一次说清：目标、上下文、验收标准；很快就结束的会话少，说明描述得清楚' },
    { key: 'discernment', name: '判断', score: Math.round(clamp(40 + Math.min(30, mSerious * 2) + Math.min(15, intN / 5) + (frugalS() >= 5 ? 15 : 0), 0, 100)),
      signal: mSerious + ' 个主力模型 · ' + intN + ' 次主动中断纠偏', desc: '判断 AI 的产出：按任务挑模型，发现方向不对及时打断和纠正' },
    { key: 'diligence', name: '尽责', score: Math.round(clamp(30 + Math.min(35, testShare * 120) + Math.min(35, commitShare * 150), 0, 100)),
      signal: ps(testShare * 100) + ' 的会话跑了测试 · ' + ps(commitShare * 100) + ' 的会话完成提交', desc: '对结果负责：验证、测试、评审后再交付' },
  ];
  function frugalS() { var lt = sum(rows.filter(function (x) { return /luna|terra|mini|haiku|flash|nano|lite/i.test(x.model); }), 'tok'); return tok ? lt / tok * 100 : 0; }
  // ---------- 成就徽章只统计近 6 个月（滚动窗口，约 183 天）：门槛按「炫彩 ≈ 前 10%、银 ≈ 中位数」设计
  var BADGE_DAYS = 183, Y0 = TODAY - (BADGE_DAYS - 1) * DAY, badgeWindow = { days: BADGE_DAYS, from: dkey(Y0), label: '近 6 个月' };
  if (!opt._badgeYear) {
    var yo = {};
    for (var ok in opt) yo[ok] = opt[ok];
    yo._badgeYear = true; yo.spanDays = null; yo.role = role;
    var yi = computeInsights(rows.filter(function (x) { return x.ts >= Y0; }), calls.filter(function (x) { return x.ts >= Y0; }), cmds.filter(function (x) { return x.ts >= Y0; }), yo);
    badges = yi.badges; bsum = yi.badgeSummary; levelInfo = yi.level;
  }

  var summary = '综合评分 ' + score + ' 分（' + grade + ' 级，' + verdict + '）' + (penalty ? '：维度得分 ' + baseScore + ' 分，还留有 ' + penalty + ' 分成长空间。' : '，各方面都很出色。') +
    (issues.length ? '下一步可以试试：' + issues[0].title + '。' : '继续保持！');
  var notes = [];
  if (autoSess.size || subCount) notes.push('作息、连续天数和会话类指标已排除 ' + autoSess.size + ' 个自动化任务会话、' + subCount + ' 个子代理会话');
  if (tools.some(function (c) { return c.tool === 'codex'; })) notes.push('Codex 内置工具不记录调用状态，工具调用健康度只统计 MCP 与其他工具');
  return { score: score, baseScore: baseScore, penalty: penalty, grade: grade, verdict: verdict, title: title, tags: tags, summary: summary, dims: dims, highlights: hl, issues: issues,
    fluency: fluency, badgeWindow: badgeWindow, role: role, roleAuto: roleAuto, roleName: roleName, roleSignals: { projectCodeSessions: codeProjSess.size, codeEditSessions: codeSess.size, codeFileEdits: codeN, devCommandSessions: devSess.size, devCommands: devN, projectCodeShare: Math.round(devShare * 1000) / 1000, humanSessions: hs0.size, rule: '至少 3 个本人会话涉及项目代码（改过代码文件或运行过开发命令），并且占本人会话 5% 以上，判为技术岗位' }, weights: W,
    badges: badges, badgeSummary: bsum, notes: notes, signals: signals, level: levelInfo, levelOf: levelOf, challenges: challenges, weekStart: dkey(wkStart),
    facts: { tok: tok, cost: cost, sessions: sessKeys.size, activeDays: hActive.length, span: span, streak: best, cmdN: cmdN, cmdBad: cmdFail, mcpN: mcpN, hit: hit } };
}
`;
type InsightFn = (rows: any[], calls: any[], cmds: any[], opt: any) => any;
const computeInsights: InsightFn = new Function(INSIGHTS_JS + '\nreturn computeInsights;')();

function insightsFromPayload(p: ReturnType<typeof buildPayload>) {
  const at = (day: string, h: number) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d, h).getTime(); };
  const rows = p.rows.map(([s, m, d, h, calls, inp, out, cr, cw, reas, cost]) => {
    const ss = p.sessions[s] as any[];
    return { tool: TOOLS[ss[0]], s, proj: p.projects[ss[2]] || '', model: p.models[m], day: p.days[d], h, ts: at(p.days[d], h), calls, inp, out, cr, cw, reas, tok: inp + out + cr + cw, cost };
  });
  const sessions = p.sessions.map((ss: any[]) => ({ tool: TOOLS[ss[0]], title: ss[3], start: ss[4], end: ss[5], proj: p.projects[ss[2]] || '', ...((p as any).sessionMeta?.[TOOLS[ss[0]]+'\0'+ss[1]] || {}) }));
  const calls = p.calls.map(([s, kind, n, d, h, via, cnt, err, known]) => ({ tool: TOOLS[(p.sessions[s] as any[])[0]], s, kind, name: p.callNames[n], via, n: cnt, err, known: known ?? (TOOLS[(p.sessions[s] as any[])[0]] === 'codex' ? err : cnt), ts: at(p.days[d], h) }));
  const cmds = p.cmds.map(([s, n, d, h, code, cnt]) => ({ tool: TOOLS[(p.sessions[s] as any[])[0]], s, name: p.cmdNames[n], prog: p.cmdNames[n].split(' ')[0], code, n: cnt, ts: at(p.days[d], h) }));
  const role = (p as any).role || ((p as any).report && (p as any).report.role) || 'auto';
  const codeEdits: Record<number, number> = {}; for (const [si, n] of (p as any).edits || []) codeEdits[si] = (codeEdits[si] || 0) + n;
  return computeInsights(rows, calls, cmds, { toolLabel: TOOL_LABEL, now: Date.now(), unpriced: p.unpriced, codeEdits, role: /非|non/i.test(role) ? 'nontech' : /技术|tech/i.test(role) ? 'tech' : 'auto', sessions });
}

// ---------------------------------------------------------------- Agent 分析：导出数据包 / 读取 Agent 报告

/**
 * 会话样本：给 Agent 做逐会话的简要归类（参考 Claude Code /insights 的 facet 思路：目标类型、结果、摩擦点）。
 * 取本人发起的会话（排除子代理和自动化），按 Token 取前 30 个，再补最近 15 个，只含标题与统计，不含对话正文。
 */
function sessionSamples(p: ReturnType<typeof buildPayload>) {
  const sess = p.sessions as any[][];
  const agg = new Map<number, { tok: number; cost: number; calls: number; models: Set<string>; cmd: number; cmdFail: number; toolErr: number; tools: number; skills: Map<string, number>; mcp: Map<string, number>; failCmds: Map<string, number> }>();
  const get = (s: number) => { let o = agg.get(s); if (!o) agg.set(s, o = { tok: 0, cost: 0, calls: 0, models: new Set(), cmd: 0, cmdFail: 0, toolErr: 0, tools: 0, skills: new Map(), mcp: new Map(), failCmds: new Map() }); return o; };
  for (const r of p.rows) { const o = get(r[0]); o.tok += r[5] + r[6] + r[7] + r[8]; o.cost += r[10]; o.calls += r[4]; o.models.add(p.models[r[1]]); }
  for (const [s, kind, n, , , , cnt, err] of p.calls) {
    const o = get(s), name = p.callNames[n];
    if (kind === 2) o.skills.set(name, (o.skills.get(name) || 0) + cnt);
    else if (kind === 1) o.mcp.set(name.split('::')[0], (o.mcp.get(name.split('::')[0]) || 0) + cnt);
    o.tools += cnt; o.toolErr += err;
  }
  for (const [s, n, , , code, cnt] of p.cmds) {
    const o = get(s), name = p.cmdNames[n];
    o.cmd += cnt;
    if (code !== 0 && code !== 130 && !(code === 1 && /^(rg|grep|diff|test)\b/.test(name))) { o.cmdFail += cnt; o.failCmds.set(name + ' → ' + code, (o.failCmds.get(name + ' → ' + code) || 0) + cnt); }
  }
  const titleCount = new Map<string, number>();
  for (const ss of sess) titleCount.set(ss[3], (titleCount.get(ss[3]) || 0) + 1);
  const human = [...agg.keys()].filter((s) => { const t = String(sess[s][3] || ''); return !t.startsWith('[子代理]') && !(t && (titleCount.get(t) || 0) >= 10); });
  const pick = new Set([...human].sort((a, b) => agg.get(b)!.tok - agg.get(a)!.tok).slice(0, 30));
  for (const s of [...human].sort((a, b) => sess[b][4] - sess[a][4]).slice(0, 15)) pick.add(s);
  const top = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => k + ' ×' + v);
  return [...pick].sort((a, b) => sess[b][4] - sess[a][4]).map((s) => {
    const ss = sess[s], o = agg.get(s)!;
    return { tool: TOOL_LABEL[TOOLS[ss[0]]], title: ss[3] || '(无标题)', project: path.basename(p.projects[ss[2]] || '') || '(未知)',
      start: new Date(ss[4]).toISOString(), minutes: Math.round((ss[5] - ss[4]) / 60000), modelCalls: o.calls,
      tok: o.tok, costCny: +o.cost.toFixed(2), models: [...o.models].slice(0, 3), toolCalls: o.tools, toolErrors: o.toolErr,
      commands: o.cmd, commandFailures: o.cmdFail, failedCommands: top(o.failCmds, 3), skills: top(o.skills, 4), mcp: top(o.mcp, 3) };
  });
}

/** 锐评与 Agent 共用的口径说明：容易误读的字段先讲清楚，roast.md 的禁区也引用这里 */
const CONTEXT_NOTES = [
  '会话样本只有标题与统计，不能证明任务完成、需求质量或个人能力',
  '费用是日志金额与离线单价的估算，不是订阅账单或实际支付',
  '命令链的退出码不能精确归因到每个子命令；rg/grep/diff/test 返回 1 多为“没找到/有差异”，不算失败',
  'Codex 内置工具不记录调用状态；未知结果不能写成失败或成功，MCP 失败率只用已知结果作分母',
  '作息、会话时长与重试类信号已排除自动化任务与子代理会话；会话时长是首末记录间隔，可能包含中途离开',
  '缓存读 Token 是上下文的重复计费，不是“阅读量”，不能换算成读了多少书',
  'roastSignals 中 sampleOk=false 的信号样本不足，不能作为锐评证据',
  '用量高不代表能力强，用量低也不代表能力弱；锐评只针对使用习惯，不评价人',
];

/**
 * 锐评信号：确定性计算，供 Agent 写锐评与 --check-report 对账。每个信号带 sampleOk（是否达到最小样本量）。
 * 作息、重试与跨会话踩坑复用规则引擎的中间结果（ins.signals），与建议里的数字一致；不含项目名与会话标题。
 */
function roastSignals(p: ReturnType<typeof buildPayload>, ins: any, tools: any[], models: any[], projects: any[]) {
  const g = ins.signals || {}, r3 = (x: number) => +(+x || 0).toFixed(3), DAY = 864e5;
  const tok = (r: number[]) => r[5] + r[6] + r[7] + r[8], total = p.rows.reduce((a, r) => a + tok(r), 0);
  const T = (s: number) => TOOLS[(p.sessions[s] as any[])[0]];
  const combo = new Map<string, number[]>();
  for (const r of p.rows) { const k = T(r[0]) + '|' + p.models[r[1]], o = combo.get(k) || [0, 0, 0, 0]; o[0] += r[10]; o[1] += r[5]; o[2] += r[7]; o[3] += r[8]; combo.set(k, o); }
  const worst = [...combo].filter(([k, o]) => o[0] >= 200 && !/auto-review|unknown/.test(k)).map(([k, o]) => ({ tool: TOOL_LABEL[k.split('|')[0] as Tool], model: k.split('|').slice(1).join('|'), cacheHit: r3(o[2] / Math.max(1, o[1] + o[2] + o[3])), costCny: +o[0].toFixed(2) }))
    .sort((a, b) => a.cacheHit - b.cacheHit)[0];
  const days = [...p.days].sort(), dt = (k: string) => new Date(k.replace(/-/g, '/')).getTime(), end = days.length ? dt(days[days.length - 1]) : 0, span = days.length ? Math.round((end - dt(days[0])) / DAY) + 1 : 0;
  const sk = new Map<string, { n: number; last: string }>(), mcp = new Map<string, number[]>();
  for (const [s, kind, n, d, , , cnt, err, known] of p.calls as any[]) {
    if (kind === 2) { const o = sk.get(p.callNames[n]) || { n: 0, last: '' }; o.n += cnt; if (p.days[d] > o.last) o.last = p.days[d]; sk.set(p.callNames[n], o); }
    else if (kind === 1) { const k = p.callNames[n].split('::')[0], o = mcp.get(k) || [0, 0, 0]; o[0] += cnt; o[1] += err; o[2] += known ?? (T(s) === 'codex' ? err : cnt); mcp.set(k, o); }
  }
  const abandoned = [...sk.values()].filter((o) => o.n <= 2 && new Date(o.last.replace(/-/g, '/')).getTime() <= end - 30 * DAY).length;
  const mcpRates = [...mcp].map(([server, o]) => ({ server, calls: o[0], errors: o[1], known: o[2], value: o[2] ? r3(o[1] / o[2]) : 0 })).sort((a, b) => Number(b.known >= 20) - Number(a.known >= 20) || b.value - a.value || b.known - a.known);
  const mt = mcpRates[0];
  const pricey = models.filter((m) => m.tok >= 1e6 && m.costCny > 0).sort((a, b) => b.costPerMTok - a.costPerMTok);
  const dayTok = new Map<string, number>(); for (const r of p.rows) dayTok.set(p.days[r[2]], (dayTok.get(p.days[r[2]]) || 0) + tok(r));
  const peak = [...dayTok].sort((a, b) => b[1] - a[1])[0];
  const human = g.humanSessions || 0, cmdOk = (g.cmdN || 0) >= 50;
  return {
    note: '确定性统计，锐评每句都要引用这里或 facts 其他字段的具体数值；sampleOk=false 的信号不能引用。比例为 0–1 小数',
    nightShare: { value: r3(g.nightShare), nightTok: g.nightTok || 0, sampleOk: (g.nightTok || 0) >= 1e7 },
    nightSessions30d: { value: g.nightNights30d || 0, humanSessions30d: g.humanSessions30d || 0, sampleOk: (g.humanSessions30d || 0) >= 10 },
    weekendShare: { value: r3(g.weekendShare), activeDays: p.days.length, sampleOk: p.days.length >= 14 },
    retryLoops: { value: g.retryLoops || 0, top: (g.retryTop || []).map((e: any[]) => ({ cmd: e[0], count: e[1] })), commands: g.cmdN || 0, sampleOk: cmdOk },
    repeatFailAcrossSessions: { value: g.repeatFail || 0, top: (g.repeatFailTop || []).map((e: any[]) => ({ cmd: e[0], sessions: e[1] })), sampleOk: cmdOk },
    cacheHitByTool: { value: tools.map((t) => ({ tool: t.tool, cacheHit: t.cacheHit, tok: t.tok })), sampleOk: total >= 1e6 },
    worstCacheCombo: worst ? { ...worst, value: worst.cacheHit, sampleOk: true } : { tool: null, model: null, value: null, costCny: 0, sampleOk: false },
    skillAbandon: { value: abandoned, total: sk.size, share: sk.size ? r3(abandoned / sk.size) : 0, spanDays: span, sampleOk: sk.size >= 5 && span >= 60 },
    mcpFailTop: mt ? { server: mt.server, errors: mt.errors, known: mt.known, value: mt.value, sampleOk: mt.known >= 20 } : { server: null, errors: 0, known: 0, value: 0, sampleOk: false },
    singleProjectShare: { value: total && projects.length ? r3(projects[0].tok / total) : 0, projects: p.projects.length, sampleOk: p.sessions.length >= 10 && projects.length > 0 },
    longestSessionMinutes: { value: g.longestSessionMinutes || 0, humanSessions: human, resumedSessionsExcluded: g.resumedSessions || 0, sampleOk: human >= 10 },
    marathonCount: { value: g.marathonCount || 0, thresholdMinutes: 180, humanSessions: human, sampleOk: human >= 10 },
    expensiveModelShare: pricey.length ? { model: pricey[0].model, costPerMTok: pricey[0].costPerMTok, value: r3(pricey[0].tok / Math.max(1, total)), sampleOk: pricey.length >= 2 } : { model: null, costPerMTok: 0, value: 0, sampleOk: false },
    peakDay: peak ? { day: peak[0], value: peak[1], sampleOk: p.days.length >= 7 } : { day: null, value: 0, sampleOk: false },
  };
}

/** 给 Agent 分析用的数据包：规则估算结果（参考）+ 各维度明细。评分规则见 references/scoring.md。 */
function buildFacts(p: ReturnType<typeof buildPayload>) {
  const ins = insightsFromPayload(p);
  const T = (s: number) => TOOLS[(p.sessions[s] as any[])[0]];
  const sess = p.sessions as any[][];
  const byKey = <K>(arr: any[], kf: (x: any) => K, vf: (x: any) => number[], n: number) => {
    const g = new Map<K, number[]>();
    for (const x of arr) { const k = kf(x), v = vf(x), o = g.get(k); if (o) v.forEach((y, i) => { o[i] += y; }); else g.set(k, v.slice()); }
    return g;
  };
  const rows = p.rows;
  const tok = (r: number[]) => r[5] + r[6] + r[7] + r[8];
  const tools = [...byKey(rows, (r) => T(r[0]), (r) => [tok(r), r[10], r[4], r[5], r[7], r[8]], 6)].map(([t, v]) => ({ tool: TOOL_LABEL[t as Tool], tok: v[0], costCny: +v[1].toFixed(2), modelCalls: v[2], cacheHit: +(v[4] / Math.max(1, v[3] + v[4] + v[5])).toFixed(3) }))
    .sort((a, b) => b.tok - a.tok);
  const models = [...byKey(rows, (r) => p.models[r[1]], (r) => [tok(r), r[10], r[4]], 3)].map(([k, v]) => ({ model: k, tok: v[0], costCny: +v[1].toFixed(2), costPerMTok: v[0] ? +(v[1] / v[0] * 1e6).toFixed(2) : 0, calls: v[2] }))
    .sort((a, b) => b.tok - a.tok).slice(0, 20);
  const projAgg = new Map<string, { tok: number; cost: number; ss: Set<number>; days: Set<string> }>();
  for (const r of rows) { const pj = p.projects[sess[r[0]][2]] || '(未知)'; const o = projAgg.get(pj) || { tok: 0, cost: 0, ss: new Set(), days: new Set() }; o.tok += tok(r); o.cost += r[10]; o.ss.add(r[0]); o.days.add(p.days[r[2]]); projAgg.set(pj, o); }
  const projects = [...projAgg].map(([k, o]) => { const d = [...o.days].sort(); return { project: k, tok: o.tok, costCny: +o.cost.toFixed(2), sessions: o.ss.size, activeDays: d.length, firstDay: d[0], lastDay: d[d.length - 1] }; })
    .sort((a, b) => b.tok - a.tok).slice(0, 15);
  const weekly = new Map<string, number[]>();
  for (const r of rows) { const d = new Date(p.days[r[2]].replace(/-/g, '/')); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); const k = dayKey(d); const o = weekly.get(k) || [0, 0]; o[0] += tok(r); o[1] += r[10]; weekly.set(k, o); }
  const hours = new Array(24).fill(0), weekdays = new Array(7).fill(0);
  for (const r of rows) { hours[r[3]] += tok(r); weekdays[new Date(p.days[r[2]].replace(/-/g, '/')).getDay()] += tok(r); }
  const cmdAgg = new Map<string, { n: number; nonzero: number; codes: Map<number, number> }>();
  for (const [, n, , , code, cnt] of p.cmds) { const k = p.cmdNames[n]; const o = cmdAgg.get(k) || { n: 0, nonzero: 0, codes: new Map() }; o.n += cnt; if (code !== 0) { o.nonzero += cnt; o.codes.set(code, (o.codes.get(code) || 0) + cnt); } cmdAgg.set(k, o); }
  const commands = [...cmdAgg].sort((a, b) => b[1].n - a[1].n).slice(0, 40).map(([k, o]) => ({ cmd: k, runs: o.n, nonZeroExit: o.nonzero, topExitCodes: [...o.codes].sort((a, b) => b[1] - a[1]).slice(0, 3) }));
  const callAgg = (kind: number, keyf: (name: string) => string) => {
    const g = new Map<string, { n: number; err: number; ss: Set<number> }>();
    for (const [s, k, n, , , , cnt, err] of p.calls) { if (k !== kind) continue; const key = keyf(p.callNames[n]); const o = g.get(key) || { n: 0, err: 0, ss: new Set() }; o.n += cnt; o.err += err; o.ss.add(s); g.set(key, o); }
    return [...g].sort((a, b) => b[1].n - a[1].n).map(([name, o]) => ({ name, calls: o.n, errors: o.err, sessions: o.ss.size }));
  };
  return {
    kind: 'token-usage-facts', version: 3, skillVersion: VERSION, generatedAt: new Date().toISOString(), factsHash: snapshotHash(p),
    quality: (p as any).quality, costCoverage: (p as any).costCoverage, pricing: p.currency, pricingMatches:(p as any).pricingMatches || {},
    diagnostics:(p as any).diagnostics || buildDiagnostics(p),
    taskGroups:(p as any).taskGroups || [], comparison:(p as any).comparison || null,
    sampleCoverage: {selected:sessionSamples(p).length,total:p.sessions.length,method:'Token 前 30 + 最近 15；标题与统计摘要，不能证明任务完成情况'},
    scope: (p.filter.since ? p.filter.since + ' 起' : '全部时间') + (p.filter.until ? ' 至 '+p.filter.until : '') + ' · ' + Object.keys(p.sources).map(t=>TOOL_LABEL[t as Tool]).join(' / '),
    guide: '按 AI 用量洞察（token-usage）Skill 的 references/scoring.md 与 references/badges.md 分析本文件，把结果写到 ~/.token-usage/report.json，再运行脚本生成看板。所有数字都是本地日志的粗略统计。',
    totals: { tok: p.rows.reduce((a, r) => a + tok(r), 0), costCny: +p.rows.reduce((a, r) => a + r[10], 0).toFixed(2), sessions: p.sessions.length, days: p.days.length, firstDay: [...p.days].sort()[0], unpricedModels: p.unpriced },
    ruleEngine: { note: '内置规则的估算结果，供参考，可以采纳、调整或推翻', role: ins.role, roleName: ins.roleName, roleAuto: ins.roleAuto, roleSignals: ins.roleSignals, weights: ins.weights,
      fluency: ins.fluency, badgeWindow: ins.badgeWindow, level: ins.level, challenges: ins.challenges,
      score: ins.score, baseScore: ins.baseScore, growthRoom: ins.penalty, grade: ins.grade, tags: ins.tags, dims: ins.dims,
      highlights: ins.highlights.map((h: any) => h.text), suggestions: ins.issues.map((i: any) => ({ level: ({ 3: '优先', 2: '推荐', 1: '可选' } as any)[i.level], category: i.cat, title: i.title, detail: i.detail, advice: i.advice })),
      badges: ins.badges.map((b: any) => ({ id: b.id, name: b.name, icon: b.icon, series: b.series, tier: b.tier, tierName: b.tierName, value: b.value, next: b.next, fun: b.fun, techTrack: !!b.track })), notes: ins.notes, facts: ins.facts },
    tools, models, projects,
    sessionSamples: sessionSamples(p),
    weekly: [...weekly].sort((a, b) => a[0].localeCompare(b[0])).slice(-26).map(([week, v]) => ({ week, tok: v[0], costCny: +v[1].toFixed(2) })),
    hoursTok: hours, weekdaysTok: weekdays,
    commands, mcpServers: callAgg(1, (n) => n.split('::')[0]).slice(0, 20), skills: callAgg(2, (n) => n).slice(0, 30), builtinTools: callAgg(0, (n) => n).slice(0, 25),
    roastSignals: roastSignals(p, ins, tools, models, projects), contextNotes: CONTEXT_NOTES,
  };
}

/** 读取 Agent 写的评分报告（~/.token-usage/report.json 或 --report 指定） */
function loadReport(file: string | null, disabled: boolean): any {
  if (disabled) return null;
  const f = file || path.join(OUT_DIR, 'report.json');
  if (!fs.existsSync(f)) { if (file) warn(`报告文件不存在: ${f}`); return null; }
  try {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (r.kind !== 'token-usage-report') throw new Error('kind 应为 token-usage-report');
    if (!r || typeof r !== 'object') throw new Error('报告必须是对象');
    process.stderr.write(`[报告       ] 已加载 Agent 评分报告：${r.score} 分 · ${r.generatedAt || '未注明时间'}\n`);
    return r;
  } catch (e) { warn(`报告文件 ${f} 无效：${(e as Error).message}（看板将只显示规则估算）`); return null; }
}

// ================================================================ Agent 报告校验（--check-report）
//
// 让「Agent 必须分析」从文档要求变成可检查的约束：生成看板时发现报告缺失 / 过期 / 不合规，
// 会在终端输出「需要 Agent 分析」的步骤；Agent 写完报告后必须运行 --check-report 并改到通过。


const FLUENCY_NAMES = ['委派', '描述', '判断', '尽责'];
interface ReportCheck { state: 'none' | 'invalid' | 'stale' | 'ok'; errors: string[]; warnings: string[]; ageDays: number | null; file: string }

function reportPath(file: string | null) { return file || path.join(OUT_DIR, 'report.json'); }
function readReportRaw(file: string): { r: any; err: string | null } {
  if (!fs.existsSync(file)) return { r: null, err: null };
  try { return { r: JSON.parse(fs.readFileSync(file, 'utf8')), err: null }; } catch (e) { return { r: null, err: 'JSON 解析失败：' + (e as Error).message }; }
}

const FACTS_FILE = path.join(OUT_DIR, 'facts.json');

function readFacts(f: string): { generatedAt: string } | null {
  try { const d = JSON.parse(fs.readFileSync(f, 'utf8')); return d && d.kind === 'token-usage-facts' && d.generatedAt ? d : null; } catch { return null; }
}

// ---------------------------------------------------------------- 锐评校验：证据对账、标签、长度、禁词与隐私
// 档位梗名与 S/A/B/C/D 对应，写法见 references/roast.md；锐评只是文案层，不改分
const ROAST_TIERS: Record<string, string> = { S: '无懈可击·只能挑刺', A: '能打但漏电', B: '半夸半捅', C: '数据有点辣眼', D: '火力全开·只打习惯' };
const ROAST_CATEGORIES = ['作息', '成本', '重试', '生态', '专注', '其他'];
// 软警告：排名、能力、人身类词汇；锐评只谈使用习惯
const ROAST_BANNED = /前\s*\d+(?:\.\d+)?\s*%|碾压|吊打|击败了|超过了?\s*\d+(?:\.\d+)?\s*%\s*的?(?:人|用户|开发者|同行)|排名|菜鸡|菜|不会|水平|智商|能力|脑子|弱智|白痴|蠢|笨|废物|垃圾|丑|胖|秃|老了|年纪|性别|男的|女的|地域/;

/** 解析 facts 路径：支持 a.b[0].c 与 arr[id=x]；途经或命中 sampleOk=false 的对象时 sampleOk 为 false */
function resolveFactsPath(facts: any, p: string): { ok: boolean; value?: any; sampleOk: boolean; error?: string } {
  if (typeof p !== 'string' || !p.trim()) return { ok: false, sampleOk: true, error: '路径为空' };
  const re = /(?:^|\.)([^.[\]=\s]+)|\[(\d+)\]|\[([^=\]]+)=([^\]]*)\]/y, own = (o: any, k: string) => o != null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
  let cur = facts, i = 0, sampleOk = true;
  while (i < p.length) {
    re.lastIndex = i; const m = re.exec(p);
    if (!m) return { ok: false, sampleOk, error: '路径语法无效（支持 a.b[0].c 与 arr[id=x]）' };
    if (cur && typeof cur === 'object' && cur.sampleOk === false) sampleOk = false;
    if (m[1] !== undefined) { if (!own(cur, m[1])) return { ok: false, sampleOk, error: '找不到字段 ' + m[1] }; cur = cur[m[1]]; }
    else if (m[2] !== undefined) { if (!Array.isArray(cur) || +m[2] >= cur.length) return { ok: false, sampleOk, error: '下标越界 [' + m[2] + ']' }; cur = cur[+m[2]]; }
    else { const k = m[3].trim(), v = m[4].trim().replace(/^(['"])(.*)\1$/, '$2'); if (!Array.isArray(cur)) return { ok: false, sampleOk, error: m[0] + ' 只能用于数组' }; cur = cur.find((x: any) => own(x, k) && String(x[k]) === v); if (cur === undefined) return { ok: false, sampleOk, error: '数组中没有 ' + k + '=' + v }; }
    i = re.lastIndex;
  }
  if (cur && typeof cur === 'object' && cur.sampleOk === false) sampleOk = false;
  return { ok: true, value: cur, sampleOk };
}

/** 证据值对账：数值允许 ±1% 或按书写精度四舍五入，可写成百分数或带 万/亿/k/M/B；字符串需包含。对象与数组返回 null（无法逐值比对） */
function evidenceMatches(actual: any, claimed: any): boolean | null {
  if (claimed === undefined || claimed === null || claimed === '') return false;
  if (actual !== null && typeof actual === 'object') return null;
  if (typeof actual === 'number') {
    const unit: Record<string, number> = { '万': 1e4, '亿': 1e8, k: 1e3, K: 1e3, M: 1e6, B: 1e9 };
    const cands: number[][] = typeof claimed === 'number' ? [[claimed, (String(claimed).split('.')[1] || '').length, 1]]
      : [...String(claimed).matchAll(/(-?\d+(?:\.\d+)?)\s*(%|万|亿|k|K|M|B)?/g)].map((m) => [Number(m[1]) * (m[2] === '%' ? 0.01 : unit[m[2]] || 1), (m[1].split('.')[1] || '').length, m[2] === '%' ? 0.01 : unit[m[2]] || 1]);
    return cands.some(([v, dec, mul]) => [v, ...(Math.abs(actual) <= 1 && Math.abs(v) > 1 && Math.abs(v) <= 100 ? [v / 100] : [])].some((c) => {
      const tol = Math.max(Math.abs(actual) * 0.01, 0.5 * Math.pow(10, -dec) * mul * (c !== v ? 0.01 : 1)) + 1e-12;
      return Math.abs(actual - c) <= tol;
    }));
  }
  if (typeof actual === 'string') return actual === String(claimed) || actual.includes(String(claimed)) || String(claimed).includes(actual);
  return String(actual) === String(claimed);
}

/** 锐评块的校验；errors/warnings 统一加「[锐评]」前缀，便于分组输出 */
function checkRoast(r: any, p: Payload, facts: any, factsNote: string, res: ReportCheck) {
  const E = (m: string) => res.errors.push('[锐评] ' + m), W = (m: string) => res.warnings.push('[锐评] ' + m);
  const len = (s: string) => [...s].length;
  if (r.tone != null && r.tone !== 'neutral' && r.tone !== 'roast') E('tone 只能是 neutral 或 roast');
  const R0 = r.roast;
  if (r.tone === 'roast') {
    if (typeof r.title !== 'string' || !r.title.trim()) E('tone=roast 时仍需中性 title（关闭锐评或匿名分享时兜底）');
    if (typeof r.summary !== 'string' || !r.summary.trim()) E('tone=roast 时仍需中性 summary（关闭锐评或匿名分享时兜底）');
    if (!R0 || typeof R0 !== 'object') { E('tone=roast 时必须提供 roast 对象'); return; }
  }
  if (R0 == null) return;
  if (typeof R0 !== 'object' || Array.isArray(R0)) { E('roast 应为对象'); return; }
  for (const k of ['score', 'grade', 'adjust', 'delta', 'dims']) if (k in R0) E('roast 不能包含 ' + k + '：锐评不改分，分数只由 score 决定');
  if (typeof R0.headline !== 'string' || !R0.headline.trim()) E('roast.headline 必须是非空字符串');
  else if (len(R0.headline) > 100) E('roast.headline 超过 100 字');
  if (!Array.isArray(R0.roasts) || !R0.roasts.length) E('roast.roasts 至少需要 1 条');
  if (R0.tags != null) {
    if (!Array.isArray(R0.tags)) E('roast.tags 应为数组');
    else { if (R0.tags.length > 5) E('roast.tags 最多 5 个'); R0.tags.forEach((t: any, i: number) => { if (typeof t !== 'string' || !t.trim()) E('roast.tags[' + i + '] 应为非空字符串'); else { if (len(t) > 6) E('roast.tags[' + i + '] 超过 6 字'); if (/[#@]/.test(t)) E('roast.tags[' + i + '] 不能包含 # 或 @'); } }); }
  }
  if (R0.tier != null) {
    if (typeof R0.tier !== 'string') E('roast.tier 应为字符串');
    else if (!Object.values(ROAST_TIERS).includes(R0.tier)) W('roast.tier「' + R0.tier + '」不在 references/roast.md 的档位表中');
    else if (Number.isFinite(r.score)) { const gr = r.score >= 90 ? 'S' : r.score >= 80 ? 'A' : r.score >= 70 ? 'B' : r.score >= 60 ? 'C' : 'D'; if (ROAST_TIERS[gr] !== R0.tier) W('roast.tier 与 score 对应的档位（' + gr + '「' + ROAST_TIERS[gr] + '」）不一致'); }
  }
  for (const k of ['closing', 'headline']) if (R0[k] != null && typeof R0[k] !== 'string') E('roast.' + k + ' 应为字符串');
  if (typeof R0.closing === 'string' && len(R0.closing) > 120) E('roast.closing 超过 120 字');
  if (R0.safety != null && (R0.safety.noPersonalAttack !== true || R0.safety.dataOnly !== true)) W('roast.safety 自检未全部为 true，请按 roast.md 自检清单复核');
  let unverified = 0;
  const checkEvidence = (ev: any, where: string) => {
    if (!Array.isArray(ev) || !ev.length) { E(where + ' 需要非空 evidence 数组'); return; }
    ev.forEach((e: any, i: number) => {
      const at = where + '[' + i + ']';
      if (!e || typeof e.path !== 'string') { E(at + ' 需要 path'); return; }
      if (e.value === undefined || e.value === null || e.value === '') { E(at + ' 需要 value（读到的具体数值）'); return; }
      if (!facts) return;
      const hit = resolveFactsPath(facts, e.path);
      if (!hit.ok) { E(at + ' 路径 ' + e.path + ' 无法在 facts.json 中解析：' + hit.error); return; }
      if (!hit.sampleOk) { E(at + ' 引用的信号 ' + e.path + ' 样本不足（sampleOk=false），不能作为锐评证据'); return; }
      const ok = evidenceMatches(hit.value, e.value);
      if (ok === false) E(at + ' ' + e.path + ' 的值与 facts.json 不符：写的是 ' + JSON.stringify(e.value) + '，实际为 ' + JSON.stringify(hit.value));
      else if (ok === null) unverified++;
    });
  };
  const textOf = (x: any, where: string, max: number) => { if (typeof x?.text !== 'string' || !x.text.trim()) E(where + '.text 必须是非空字符串'); else if (len(x.text) > max) E(where + '.text 超过 ' + max + ' 字'); };
  if (typeof R0.headline === 'string') checkEvidence(R0.headlineEvidence, 'roast.headlineEvidence');
  (Array.isArray(R0.roasts) ? R0.roasts : []).forEach((x: any, i: number) => {
    const w = 'roast.roasts[' + i + ']'; textOf(x, w, 120); checkEvidence(x?.evidence, w + '.evidence');
    if (typeof x?.advice !== 'string' || !x.advice.trim()) W(w + ' 缺少 advice（先事实、再补刀、最后给台阶）');
    if (x?.category != null && !ROAST_CATEGORIES.includes(x.category)) W(w + '.category 建议使用 ' + ROAST_CATEGORIES.join('/'));
  });
  if (R0.praise != null) { if (!Array.isArray(R0.praise)) E('roast.praise 应为数组'); else R0.praise.forEach((x: any, i: number) => { textOf(x, 'roast.praise[' + i + ']', 120); checkEvidence(x?.evidence, 'roast.praise[' + i + '].evidence'); }); }
  if (unverified) W(unverified + ' 条证据指向对象或数组，无法逐值对账；建议指向具体数值（如 roastSignals.nightShare.value）');
  if (factsNote) W(factsNote);
  // 隐私：锐评里不得出现项目路径/目录名与会话标题原文
  // evidence.path 是 facts 字段名，只检查其中 [k=v] 的取值
  const strs: string[] = []; const walk = (v: any, k = '') => { if (typeof v === 'string') { if (k === 'path') strs.push(...[...v.matchAll(/\[[^=\]]+=([^\]]*)\]/g)].map((m) => m[1])); else strs.push(v); } else if (v && typeof v === 'object') Object.entries(v).forEach(([k2, x]) => walk(x, k2)); }; walk(R0);
  const projNames = new Set<string>(); for (const pj of p.projects || []) { if (!pj || /^\(.*\)$/.test(pj)) continue; projNames.add(pj); const b = path.basename(String(pj).replace(/[\\/]+$/, '')); if (len(b) >= 3) projNames.add(b); }
  const word = (n: string) => /^[\x20-\x7e]+$/.test(n) ? new RegExp('(?<![A-Za-z0-9_])' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_])') : null;
  const leakP = [...projNames].find((n) => { const re = word(n); return strs.some((x) => re ? re.test(x) : x.includes(n)); });
  if (leakP) E('锐评包含项目路径或目录名「' + leakP + '」；锐评只写习惯，不写项目名');
  const titles = new Set<string>(); for (const ss of p.sessions as any[][]) { const t = String(ss[3] || '').trim(); if (len(t) >= 6) titles.add(t); }
  const leakT = [...titles].find((t) => strs.some((x) => x.includes(t)));
  if (leakT) E('锐评包含会话标题原文；请改写为不含标题的描述');
  const prose = strs.filter((x) => !/^[\w.[\]=\-]+$/.test(x));
  const banned = prose.map((x) => ROAST_BANNED.exec(x)?.[0]).filter(Boolean);
  if (banned.length) W('锐评命中禁词「' + [...new Set(banned)].join('、') + '」：只吐槽使用习惯，不做排名、能力或人身评价');
  if (prose.some((x) => /阅读量|本书|读了.{0,6}书/.test(x))) W('锐评疑似把缓存读 Token 换算成阅读量，违反 facts.contextNotes 口径');
}

function checkReport(r: any, p: Payload, file: string, parseErr: string | null = null, factsFile = FACTS_FILE): ReportCheck {
  const res: ReportCheck = {state:'ok',errors:[],warnings:[],ageDays:null,file};
  const need=(ok:unknown,msg:string)=>{if(!ok)res.errors.push(msg);};
  if(parseErr){res.state='invalid';res.errors.push(parseErr);return res;}
  if(!r){res.state='none';return res;}
  need(r.kind==='token-usage-report','kind 应为 token-usage-report');
  if(r.score!=null) need(Number.isFinite(r.score)&&r.score>=0&&r.score<=100,'score 应为 0–100');
  if(r.score!=null&&r.grade) need(r.grade===(r.score>=90?'S':r.score>=80?'A':r.score>=70?'B':r.score>=60?'C':'D'),'grade 与 score 不一致');
  for(const k of ['tags','dims','highlights','suggestions','badges','customBadges','fluency','workAreas','whatWorks','horizon','projectRules','challenges','notes']) if(r[k]!=null) need(Array.isArray(r[k]),k+' 应为数组');
  for(const k of ['summary','title','scope','role','verdict','interactionStyle','funMoment','closing']) if(r[k]!=null) need(typeof r[k]==='string',k+' 应为字符串');
  for(const k of ['dims','fluency']) for(const d of Array.isArray(r[k])?r[k]:[]) {need(typeof d?.name==='string',k+' 需要 name');if(d?.score!=null)need(Number.isFinite(d.score)&&d.score>=0&&d.score<=100,k+' 分数应为 0–100');}
  for(const x of Array.isArray(r.suggestions)?r.suggestions:[]) need(x&&['优先','推荐','可选',1,2,3].includes(x.level),'suggestions.level 无效');
  const ids=new Set(insightsFromPayload(p).badges.map((b:any)=>b.id));
  for(const b of Array.isArray(r.badges)?r.badges:[]) {need(b&&ids.has(b.id),'未知徽章 id');if(b?.tier!=null)need(Number.isInteger(b.tier)&&b.tier>=0&&b.tier<=4||['待点亮','铜','银','金','炫彩'].includes(b.tier),'徽章 tier 无效');}
  for(const b of Array.isArray(r.customBadges)?r.customBadges:[]) need(b&&typeof b.name==='string'&&Number.isInteger(b.tier)&&b.tier>=1&&b.tier<=4,'专属徽章需要 name 与 1–4 的 tier');
  if(r.level) need(['level','xp','cur','next','progress'].every(k=>Number.isFinite(r.level[k]))&&typeof r.level.rank==='string','level 需提供 level/xp/cur/next/progress/rank');
  const at=Date.parse(r.generatedAt||'');if(Number.isFinite(at))res.ageDays=Math.max(0,Math.floor((Date.now()-at)/864e5));else res.warnings.push('未提供有效的点评日期');
  if(r.diagnostics!=null){
    need(Array.isArray(r.diagnostics),'diagnostics 应为数组');
    for(const d of Array.isArray(r.diagnostics)?r.diagnostics:[]){
      need(typeof d?.id==='string'&&typeof d?.cause==='string'&&typeof d?.title==='string','诊断需要 id/title/cause');
      need(['high','medium','low'].includes(d?.confidence),'diagnostics.confidence 应为 high/medium/low');
      need(Array.isArray(d?.steps)&&d.steps.every((x:any)=>typeof x==='string'),'诊断 steps 应为字符串数组');
      need(typeof d?.verification==='string','诊断需要 verification 验证方法');
      need(['pending','needs_verification','verified'].includes(d?.status),'诊断 status 无效');
      if(d?.status==='verified')need(typeof d.verificationEvidence==='string'&&d.verificationEvidence.length>0,'已验证诊断需要实际验证证据');
    }
  }
  const hash=snapshotHash(p);
  if(r.roast!=null||r.tone!=null){
    // 证据对账读取点评绑定的那份 facts：本机 facts.json 摘要一致时直接用；数据未变时按当前数据重算；都不匹配时只校验结构
    let facts:any=null,note='';const want=r.factsHash||hash,f:any=readFacts(factsFile);
    if(f&&f.factsHash===want&&f.roastSignals)facts=f;else if(want===hash)facts=buildFacts(p);else note='点评绑定的数据快照已不在本机 facts.json 中，证据数值未比对';
    checkRoast(r,p,facts,note,res);
  }
  if(r.factsHash&&r.factsHash!==hash){res.state='stale';res.warnings.push('数据已更新，Agent 点评保持其原始统计范围');}
  else if(!r.factsHash){res.warnings.push('旧报告未绑定数据摘要；保留原点评，建议下次分析补充 factsHash');}
  if(res.errors.length)res.state='invalid';return res;
}

function printReportCheck(c: ReportCheck) {
  console.log(`\n━━ Agent 报告校验：${c.file} ━━`);
  if (c.state === 'none') { console.log('✗ 没有找到报告文件'); return; }
  const isR = (m: string) => m.startsWith('[锐评] '), strip = (m: string) => m.replace(/^\[锐评\] /, '');
  for (const [title, list] of [['报告结构', c.errors.filter((m) => !isR(m))], ['锐评', c.errors.filter(isR).map(strip)]] as [string, string[]][])
    if (list.length) { console.log(`✗ ${title}：${list.length} 项必须修改：`); list.forEach((e, i) => console.log(`  ${i + 1}. ${e}`)); }
  for (const [title, list] of [['报告结构', c.warnings.filter((m) => !isR(m))], ['锐评', c.warnings.filter(isR).map(strip)]] as [string, string[]][])
    if (list.length) { console.log(`! ${title}：${list.length} 项建议关注：`); list.forEach((e) => console.log('  · ' + e)); }
  console.log(c.errors.length ? '结果：未通过，请按上面的提示修改 report.json 后重新运行 --check-report' : c.state === 'stale' ? '结果：格式通过；点评对应较早快照，可继续查看，也可按需更新' : '结果：通过 ✓  下一步：运行 --open 打开看板');
}

/** AI 用量洞察的必经流程：扫描 → Agent 深度分析 → 校验 → 打开看板。每次使用 Skill 都要完整走一遍 */
function printFlow(c: ReportCheck | null, stage: 'scan' | 'open') {
  console.log('看板可直接查看。需要更新 Agent 点评时：读取 facts.json → 按需分析 → --check-report → --open。');
}

function printInsights(p: ReturnType<typeof buildPayload>) {
  const rep=(p as any).report; const ins = resolveReport(rep,rep ? (p as any).reportBase || insightsFromPayload(p) : insightsFromPayload(p));
  const lv: Record<number, string> = { 3: '优先', 2: '推荐', 1: '可选' };
  console.log(`\n━━ 评分与建议（${ins.agent ? 'Agent 优先，规则补充' : '内置规则估算'}）━━\n综合评分 ${ins.score} 分（${ins.roleName} · ${ins.grade} 级，${ins.verdict}${ins.penalty ? '；维度得分 ' + ins.baseScore + '，成长空间 ' + ins.penalty + ' 分' : ''}） · 画像：${ins.tags.join(' / ')}`);
  for (const d of ins.dims) console.log(`  ${d.name.padEnd(8)} ${d.score === null ? ' – ' : String(d.score).padStart(3)}  权重 ${d.weight}%  ${d.value}`);
  const bs = ins.badgeSummary, lvI = ins.level;
  console.log(`\n成就：Lv.${lvI.level} ${lvI.rank} · ${lvI.xp} XP（距 Lv.${lvI.level + 1} 还差 ${lvI.next - lvI.xp} XP）`);
  console.log('本周挑战：' + ins.challenges.map((c: any) => (c.done ? '✓ ' : '· ') + c.name + '（' + c.value + '）').join('  '));
  console.log(`成就徽章：炫彩 ${bs[4]} · 金 ${bs[3]} · 银 ${bs[2]} · 铜 ${bs[1]} · 待点亮 ${bs[0]}`);
  for (const b of [...ins.badges].sort((a: any, c: any) => c.tier - a.tier || c.progress - a.progress)) {
    console.log(`  ${b.icon} ${(b.name + '·' + b.tierName).padEnd(10)} ${b.value}${b.tier < 4 ? '  （' + b.next + '）' : ''}`);
  }
  console.log('\n亮点与感谢:');
  for (const h of ins.highlights.slice(0, 8)) console.log(`  ${h.icon} ${h.text}`);
  console.log('\n进阶建议:');
  if (!ins.issues.length) console.log('  各方面都很出色，继续保持！');
  for (const n of ins.notes) console.log('  注：' + n);
  for (const it of ins.issues.slice(0, 12)) console.log(`  [${lv[it.level]}] ${it.title}${it.detail ? '\n       ' + it.detail : ''}\n       试试：${it.advice}`);
}

function human(n: number): string {
  if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
  return String(Math.trunc(n));
}

function printSummary(p: ReturnType<typeof buildPayload>) {
  const groups: [string, Map<string, number[]>][] = [['按工具', new Map()], ['按模型', new Map()], ['按项目', new Map()]];
  let total = 0, cost = 0, calls = 0;
  for (const [s, m, , , n, inp, out, cr, cw, , cc] of p.rows) {
    const tok = inp + out + cr + cw;
    total += tok; cost += cc; calls += n;
    const ss = p.sessions[s] as any[];
    const keys = [TOOL_LABEL[TOOLS[ss[0]]], p.models[m], p.projects[ss[2]] || '(未知)'];
    groups.forEach(([, g], i) => { const v = g.get(keys[i]) || [0, 0, 0]; v[0] += tok; v[1] += cc; v[2] += n; g.set(keys[i], v); });
  }
  const money = (x: number) => '¥' + x.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  console.log('\n注意：以下数据均为根据本地日志的大概统计计算，费用为估算，具体以各平台实际账单与用量为准。');
  console.log(`\n总 Token ${human(total)}  ·  调用 ${calls}  ·  会话 ${p.sessions.length}  ·  预估费用 ${money(cost)}（1 USD = ${p.currency.usd_cny} CNY）`);
  for (const [name, g] of groups) {
    console.log(`\n${name}:`);
    for (const [k, [tok, cc, n]] of [...g.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10)) {
      const pct = total ? (tok / total * 100).toFixed(1) : '0.0';
      console.log(`  ${k.slice(0, 56).padEnd(56)} ${human(tok).padStart(10)} ${pct.padStart(5)}%  ${money(cc).padStart(12)}  ${String(n).padStart(6)} 次`);
    }
  }
  for (const [kind, label] of [[1, 'MCP（按服务）'], [2, 'Skill']] as [number, string][]) {
    const g = new Map<string, number[]>();
    for (const [, k, n, , , , cnt, err] of p.calls) {
      if (k !== kind) continue;
      const name = kind === 1 ? p.callNames[n].split('::')[0] : p.callNames[n];
      const v = g.get(name) || [0, 0]; v[0] += cnt; v[1] += err; g.set(name, v);
    }
    if (!g.size) continue;
    const tot = [...g.values()].reduce((a, v) => a + v[0], 0);
    console.log(`\n${label}：共 ${tot} 次`);
    for (const [k, [cnt, err]] of [...g.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10)) {
      console.log(`  ${k.slice(0, 56).padEnd(56)} ${String(cnt).padStart(8)} 次${err ? `  失败 ${err}` : ''}`);
    }
  }
  {
    const g = new Map<string, number[]>();
    for (const [, n, , , code, cnt] of p.cmds) {
      const prog = p.cmdNames[n].split(' ')[0];
      const v = g.get(prog) || [0, 0]; v[0] += cnt; if (isFailure(prog, code)) v[1] += cnt; g.set(prog, v);
    }
    const tot = [...g.values()].reduce((a, v) => a + v[0], 0), bad = [...g.values()].reduce((a, v) => a + v[1], 0);
    if (tot) {
      console.log(`\n命令执行：共 ${tot} 次，成功率 ${((1 - bad / tot) * 100).toFixed(1)}%（rg/grep/diff 的退出码 1 不计为失败）`);
      for (const [k, [cnt, err]] of [...g.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 15)) {
        console.log(`  ${k.slice(0, 40).padEnd(40)} ${String(cnt).padStart(8)} 次  成功率 ${((1 - err / cnt) * 100).toFixed(1).padStart(5)}%  失败 ${err}`);
      }
    }
  }
  if (p.unpriced.length) console.log(`\n未定价模型（费用按 0 计）: ${p.unpriced.slice(0, 12).join(', ')}`);
  printInsights(p);
}

// ---------------------------------------------------------------- 无图形界面：内置服务 / 数据源文件 / Markdown 报告

/** 是否有图形界面：SSH 会话、没有 DISPLAY 的 Linux 视为无界面；TOKEN_USAGE_HEADLESS=1 可强制 */
function hasGui(): boolean {
  if (process.env.TOKEN_USAGE_HEADLESS) return false;
  if (IS_WIN) return true;
  const ssh = !!(process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
  if (process.platform === 'darwin') return !ssh;
  return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/** 启动只读的本地 HTTP 服务：/ 为看板，同目录下的 json / md / png 也可访问；端口被占用时自动顺延 */
async function serveDashboard(file: string, host: string, port: number) {
  const http = await import('node:http');
  const dir = path.dirname(file);
  const types: Record<string, string> = { '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png' };
  const srv = http.createServer((req, res) => {
    let u: string; try { u=decodeURIComponent((req.url || '/').split('?')[0]); } catch {res.writeHead(400);res.end('bad URL');return;}
    if (u === '/' || u === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(file)); return;
    }
    if(/^\/sources\/[a-f0-9]{20}\.html$/.test(u)){const source=path.join(dir,u.slice(1));if(fs.existsSync(source)){res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(fs.readFileSync(source));return;}}
    const m2 = /^\/([\w.-]+\.(json|md|png))$/.exec(u), f2 = m2 ? path.join(dir, m2[1]) : '';
    if (f2 && fs.existsSync(f2)) { res.writeHead(200, { 'content-type': types[path.extname(f2)] || 'application/octet-stream' }); res.end(fs.readFileSync(f2)); return; }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found');
  });
  let p = port;
  for (;; p++) {
    try { await new Promise<void>((ok, bad) => { srv.once('error', bad); srv.listen(p, host, () => ok()); }); break; }
    catch (e) { if ((e as any).code !== 'EADDRINUSE' || p >= port + 20) throw e; }
  }
  const lan = host === '0.0.0.0' || host === '::';
  console.log(`\n看板服务已启动（按 Ctrl-C 停止）：\n  http://${lan ? os.hostname() : host === '::1' ? '[::1]' : host}:${p}/`);
  if (lan) console.log('  注意：监听所有网卡，同一网络内的其他人也能访问；看板含项目路径与会话标题，请只在可信网络中使用。');
  else console.log(`  远程服务器上可在本机执行端口转发后用浏览器打开：\n  ssh -N -L ${p}:127.0.0.1:${p} ${os.userInfo().username}@${os.hostname()}\n  然后访问 http://127.0.0.1:${p}/`);
  console.log(`  也可以把 ${file} 拷到有浏览器的电脑上直接双击打开。`);
  await new Promise(() => {});  // 保持运行
}

type Payload = ReturnType<typeof buildPayload>;
/** 读取 --json 导出的数据源文件；多份文件（例如多台机器）会合并成一份 */
function loadPayloads(files: string[]): Payload {
  const list: any[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(d.rows) || !Array.isArray(d.sessions)) fail(`${f} 不是 token-usage 数据源文件（请用 --json 导出）`);
    const key = (d.host || '') + '|' + d.generatedAt + '|' + digest({filter:d.filter,tools:Object.keys(d.sources||{}).sort()});
    if (seen.has(key)) { warn(`${f} 与已加载的文件来自同一次导出，已跳过`); continue; }
    seen.add(key); list.push(d);
    process.stderr.write(`[数据源     ] ${path.basename(f)}：${d.host || '未知主机'} · ${d.rows.length} 行 · 导出于 ${new Date(d.generatedAt).toLocaleString('zh-CN')}\n`);
  }
  list.sort((a,b)=>a.generatedAt-b.generatedAt);
  const latest=new Map();for(const d of list)latest.set(digest({host:d.host,filter:d.filter,tools:Object.keys(d.sources||{}).sort()}),d);
  list.splice(0,list.length,...latest.values());
  if (list.length === 1) return list[0];
  if(list.some(d=>JSON.stringify(d.currency)!==JSON.stringify(list[0].currency))) fail('快照计价配置不同，请用同一价格与汇率重新导出后合并');
  const intern = () => { const arr: string[] = [], mp = new Map<string, number>(); return { arr, id(v: string) { if (!mp.has(v)) { mp.set(v, arr.length); arr.push(v); } return mp.get(v)!; } }; };
  const projects = intern(), models = intern(), days = intern(), callNames = intern(), cmdNames = intern();
  const out: any = { ...list[0], sessions: [], rows: [], calls: [], cmds: [], edits: [], sessionMeta: {}, errorEvidence: [], unpriced: [], sources: {}, host: list.map((d) => d.host).join(' + '), generatedAt: Math.max(...list.map((d) => d.generatedAt)) };
  const sessKey = new Map<string, number>();
  const rowBuckets=new Map(),callBuckets=new Map(),cmdBuckets=new Map(),editBuckets=new Map();
  for (const d of list) {
    const sMap = d.sessions.map((s: any[]) => {
      const k = s[0] + '|' + s[1] + '|' + (d.host || '');
      if (!sessKey.has(k)) { sessKey.set(k, out.sessions.length); out.sessions.push([s[0], s[1], projects.id(d.projects[s[2]]), s[3], s[4], s[5]]); }
      const target=out.sessions[sessKey.get(k)!]; target[4]=Math.min(target[4],s[4]);target[5]=Math.max(target[5],s[5]);if(s[3])target[3]=s[3];
      return sessKey.get(k)!;
    });
    for (const r of d.rows) { const row=[sMap[r[0]],models.id(d.models[r[1]]),days.id(d.days[r[2]]),...r.slice(3)];rowBuckets.set(row.slice(0,4).join('|'),row); }
    for (const c of d.calls || []) {const row=[sMap[c[0]],c[1],callNames.id(d.callNames[c[2]]),days.id(d.days[c[3]]),...c.slice(4)];callBuckets.set(row.slice(0,6).join('|'),row);}
    for (const x of d.cmds || []) {const row=[sMap[x[0]],cmdNames.id(d.cmdNames[x[1]]),days.id(d.days[x[2]]),...x.slice(3)];cmdBuckets.set(row.slice(0,5).join('|'),row);}
    for (const e of d.edits || []) editBuckets.set(sMap[e[0]],[sMap[e[0]],e[1],e[2]]);
    Object.assign(out.sessionMeta,d.sessionMeta||{});out.errorEvidence.push(...(d.errorEvidence||[]));
    for (const u of d.unpriced || []) if (!out.unpriced.includes(u)) out.unpriced.push(u);
    for (const [t, s] of Object.entries(d.sources || {}) as [string, any][]) {
      const o = out.sources[t] || (out.sources[t] = { paths: [], files: 0, calls: 0, toolCalls: 0, errors: [] });
      o.paths.push(...s.paths.map((p0: string) => (d.host ? d.host + ':' : '') + p0)); o.files += s.files; o.calls += s.calls; o.toolCalls += s.toolCalls || 0; o.errors.push(...s.errors);
    }
  }
  Object.assign(out,{rows:[...rowBuckets.values()],calls:[...callBuckets.values()],cmds:[...cmdBuckets.values()],edits:[...editBuckets.values()]});
  out.costCoverage={loggedTokens:0,estimatedTokens:0,unknownTokens:0,reportedCalls:0};
  for(const r of out.rows){out.costCoverage.loggedTokens+=r[11]||0;out.costCoverage.estimatedTokens+=r[12]||0;out.costCoverage.unknownTokens+=r[13]??(r[5]+r[6]+r[7]+r[8]);out.costCoverage.reportedCalls+=r[14]||0;}
  delete out.report;delete out.reportBase;delete out.reportStatus;delete out.toneDefault;
  Object.assign(out, { projects: projects.arr, models: models.arr, days: days.arr, callNames: callNames.arr, cmdNames: cmdNames.arr });
  process.stderr.write(`[数据源     ] 已合并 ${list.length} 份数据：${out.sessions.length} 个会话 · ${out.rows.length} 行\n`);
  return out;
}

/** Markdown 报告：优先使用 Agent 报告，否则用内置规则估算；--md - 输出到终端 */
function buildMarkdown(p: Payload): string {
  const rep = (p as any).report; const ins = resolveReport(rep, rep ? (p as any).reportBase || insightsFromPayload(p) : insightsFromPayload(p));
  const T = (s: number) => TOOL_LABEL[TOOLS[(p.sessions[s] as any[])[0]]];
  const tk = (r: number[]) => r[5] + r[6] + r[7] + r[8];
  const sumBy = (kf: (r: number[]) => string) => { const g = new Map<string, number[]>(); for (const r of p.rows) { const k = kf(r), o = g.get(k) || [0, 0, 0]; o[0] += tk(r); o[1] += r[10]; o[2] += r[4]; g.set(k, o); } return [...g].sort((a, b) => b[1][0] - a[1][0]); };
  const money = (x: number) => '¥' + x.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const tot = p.rows.reduce((a, r) => a + tk(r), 0), cost = p.rows.reduce((a, r) => a + r[10], 0);
  const L: string[] = [];
  L.push('# AI 编码用量报告', '', `> 数据为本地日志的大概统计计算，费用为估算，具体以实际为准。生成于 ${new Date(p.generatedAt).toLocaleString('zh-CN')} · ${p.host || ''} · 通过 AI 用量洞察 Skill 生成`, '');
  L.push('## 总览', '', '| 指标 | 数值 |', '|---|---|', `| Token | ${human(tot)} |`, `| 预估费用 | ${money(cost)} |`, `| 会话 | ${p.sessions.length} |`,
    `| 模型调用 | ${p.rows.reduce((a, r) => a + r[4], 0)} |`, `| 命令执行 | ${p.cmds.reduce((a, x) => a + x[5], 0)} |`, '');
  const score = ins.score, grade = ins.grade;
  L.push(`## 评分（${rep ? 'Agent 点评' : '内置规则估算'}）`, '', `**${score} 分 · ${grade} 级${ins.verdict ? ' · ' + ins.verdict : ''}** —— ${ins.title}`, '', ins.summary, '');
  const dims = ins.dims;
  L.push('| 维度 | 得分 | 说明 |', '|---|---|---|', ...dims.map((d: any) => `| ${d.name} | ${d.score ?? '–'} | ${d.value || ''} ${d.desc || ''} |`), '');
  const tone = (p as any).toneDefault || ins.tone, R0 = ins.roast;
  if (tone === 'roast' && R0 && R0.headline) {
    const ev = (list: any) => (Array.isArray(list) ? list : []).map((e: any) => '`' + e.path + '` = ' + (typeof e.value === 'object' ? JSON.stringify(e.value) : e.value)).join('；');
    L.push('## 锐评', '', '> ' + R0.headline, '');
    if (R0.headlineEvidence) L.push('依据：' + ev(R0.headlineEvidence), '');
    const meta = [R0.tier ? '档位：' + R0.tier : '', Array.isArray(R0.tags) && R0.tags.length ? '标签：' + R0.tags.join(' / ') : ''].filter(Boolean);
    if (meta.length) L.push(meta.join(' · '), '');
    for (const x of R0.roasts || []) L.push('- ' + (x.category ? '**[' + x.category + ']** ' : '') + x.text, '  - 依据：' + ev(x.evidence), ...(x.advice ? ['  - 建议：' + x.advice] : []));
    for (const x of R0.praise || []) L.push('- **[认可]** ' + x.text, '  - 依据：' + ev(x.evidence));
    if (R0.closing) L.push('', R0.closing);
    L.push('', '> 锐评只针对本地日志里的使用习惯，不评价能力，也不改变上面的评分。', '');
  }
  const hls = rep && rep.highlights ? rep.highlights.map((h: any) => (typeof h === 'string' ? h : h.text)) : ins.highlights.map((h: any) => h.text);
  L.push('## 亮点与感谢', '', ...hls.map((h: string) => '- ' + h), '');
  const sug = rep && rep.suggestions ? rep.suggestions : ins.issues.map((i: any) => ({ level: ({ 3: '优先', 2: '推荐', 1: '可选' } as any)[i.level], title: i.title, advice: i.advice }));
  L.push('## 进阶建议', '', ...sug.map((x: any) => `- **[${x.level}] ${x.title}**：${x.advice}`), '');
  const lv = ins.level;
  L.push('## 成就', '', `Lv.${lv.level} ${lv.rank} · ${lv.xp} XP · 炫彩 ${ins.badgeSummary[4]} / 金 ${ins.badgeSummary[3]} / 银 ${ins.badgeSummary[2]} / 铜 ${ins.badgeSummary[1]}`, '',
    '| 徽章 | 档位 | 当前 | 评语 |', '|---|---|---|---|', ...ins.badges.filter((b: any) => b.tier > 0).sort((a: any, b: any) => b.tier - a.tier).map((b: any) => `| ${b.icon} ${b.name} | ${b.tierName} | ${b.value} | ${b.desc || ''} |`));

  L.push('', '本周挑战：' + ins.challenges.map((c: any) => (c.done ? '✅ ' : '⬜ ') + c.name + '（' + c.value + '）').join('；'), '');
  if((p as any).diagnostics?.length){L.push('## 报错证据与分析提示词','');for(const g of (p as any).diagnostics)L.push('### '+g.tool+' / '+g.target+' · '+g.count+' 次','','```text',diagnosticPrompt(g),'```','');}
  L.push('## 按工具', '', '| 工具 | Token | 费用 | 调用 |', '|---|---|---|---|', ...sumBy((r) => T(r[0])).map(([k, v]) => `| ${k} | ${human(v[0])} | ${money(v[1])} | ${v[2]} |`), '');
  L.push('## 常用模型', '', '| 模型 | Token | 费用 |', '|---|---|---|', ...sumBy((r) => p.models[r[1]]).slice(0, 10).map(([k, v]) => `| ${k} | ${human(v[0])} | ${money(v[1])} |`), '');
  L.push('## 项目', '', '| 项目 | Token | 费用 |', '|---|---|---|', ...sumBy((r) => p.projects[(p.sessions[r[0]] as any[])[2]] || '(未知)').slice(0, 10).map(([k, v]) => `| ${k.split(/[\\/]/).pop()} | ${human(v[0])} | ${money(v[1])} |`), '');
  if (rep && rep.closing) L.push('---', '', rep.closing, '');
  return L.join('\n');
}

function openInBrowser(file: string) {
  const url = pathToFileURL(file).href;
  const [cmd, args] = IS_WIN ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args as string[], { detached: true, stdio: 'ignore' }).unref(); } catch { console.log(`请手动打开: ${url}`); }
}

// ================================================================ 命令行

const HELP = `AI 用量洞察 ${VERSION}\n用法: node token-usage.ts [选项]

  --version             显示版本\n  --no-cache            强制重新扫描\n  --share-out FILE       导出匿名分享版 HTML（移除自由文本点评与锐评）\n  --project-map FILE     项目目录映射 JSON\n  --compare FILE         与先前快照做同范围对比\n  --days N              只统计最近 N 天
  --since YYYY-MM-DD    起始日期（含）
  --until YYYY-MM-DD    结束日期（含）
  --tools a,b           只统计这些工具: ${TOOLS.join(',')}
  --path TOOL=DIR       追加数据目录，可重复（例如 claude=D:/backup/.claude/projects）
  --rate N              美元兑人民币汇率（默认 ${USD_CNY}，${PRICE_DATE}）
  --pricing FILE        自定义单价 JSON，格式 {"usd_cny":7.2,"models":{"id":[输入,输出,缓存读,缓存写]}}
  --theme FILE          加载自定义主题 / 卡片模板 JSON，可重复；~/.token-usage/themes/*.json 会自动加载
  --facts FILE          导出给 Agent 分析用的数据包（配合 Skill 的 references/scoring.md 生成评分报告）
  --report FILE         加载 Agent 写的评分报告（默认自动读取 ~/.token-usage/report.json）
  --no-report           不加载 Agent 报告，只显示内置规则估算
  --check-report        校验 Agent 报告（结构、分数与等级、徽章 id、数据摘要；锐评证据对账、标签与隐私），未通过时退出码为 1
  --tone T              默认展示语气：neutral（中性）或 roast（锐评，需报告含 roast 块）；只影响看板开关和 Markdown，不改数据
  --role R              评分按岗位计算：tech（技术岗位）、nontech（非技术岗位）或 auto（默认，按命令记录自动识别）
  --serve               启动本地 HTTP 服务查看看板（无图形界面的服务器用；--open 在无界面时也会自动改用它）
  --port N / --host H   服务端口（默认 8787，被占用时自动顺延）与监听地址（默认 127.0.0.1）
  --from FILE           不扫描本机日志，直接用 --json 导出的数据源文件生成；可重复，多台机器的数据会合并
  --md FILE             导出 Markdown 报告；FILE 写 - 时直接打印到终端
  --out FILE            HTML 输出路径（默认 ~/.token-usage/index.html）
  --json FILE           同时导出聚合数据 JSON
  --no-html             不生成 HTML，只打印汇总
  --summary             生成 HTML 的同时打印汇总
  --open                生成后用默认浏览器打开
  -h, --help            显示帮助`;

function parseArgs(argv: string[]) {
  const a = { days: 0, since: '', until: '', tools: [...TOOLS] as Tool[], paths: [] as string[], themes: [] as string[], rate: 0, pricing: '',
    out: path.join(OUT_DIR, 'index.html'), json: '', facts: '', report: '', noReport: false, checkReport: false, noHtml: false, summary: false, open: false,
    serve: false, port: 8787, host: '127.0.0.1', from: [] as string[], md: '', role: '', tone: '', noCache:false, shareOut:'', projectMap:'', compare:'' };
  const need = (i: number) => { if (i >= argv.length) fail(`${argv[i - 1]} 缺少参数值`); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    switch (k) {
      case '--version': console.log(VERSION); process.exit(0);
      case '--no-cache': a.noCache=true; break;
      case '--share-out': a.shareOut=path.resolve(need(++i)); break;
      case '--project-map': a.projectMap=path.resolve(need(++i)); break;
      case '--compare': a.compare=path.resolve(need(++i)); break;
      case '--days': a.days = Number(need(++i)); break;
      case '--since': a.since = need(++i); break;
      case '--until': a.until = need(++i); break;
      case '--tools': {
        const list = need(++i).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const bad = list.filter((t) => !(TOOLS as readonly string[]).includes(t));
        if (bad.length) fail(`未知工具: ${bad.join(',')}，可选 ${TOOLS.join(',')}`);
        a.tools = list as Tool[];
        break;
      }
      case '--path': a.paths.push(need(++i)); break;
      case '--theme': a.themes.push(path.resolve(expandHome(need(++i)))); break;
      case '--facts': a.facts = path.resolve(expandHome(need(++i))); break;
      case '--report': a.report = path.resolve(expandHome(need(++i))); break;
      case '--tone': { const v = need(++i); if (!['neutral', 'roast'].includes(v)) fail('--tone 只能是 neutral 或 roast'); a.tone = v; break; }
      case '--role': { const v = need(++i); if (!['tech', 'nontech', 'auto'].includes(v)) throw new Error('--role 只能是 tech、nontech 或 auto'); a.role = v === 'auto' ? '' : v; break; }
      case '--no-report': a.noReport = true; break;
      case '--check-report': a.checkReport = true; break;
      case '--serve': a.serve = true; break;
      case '--port': a.port = Number(need(++i)); break;
      case '--host': a.host = need(++i); break;
      case '--from': a.from.push(path.resolve(expandHome(need(++i)))); break;
      case '--md': { const v = need(++i); a.md = v === '-' ? '-' : path.resolve(expandHome(v)); break; }
      case '--rate': a.rate = Number(need(++i)); break;
      case '--pricing': a.pricing = expandHome(need(++i)); break;
      case '--out': a.out = path.resolve(expandHome(need(++i))); break;
      case '--json': a.json = path.resolve(expandHome(need(++i))); break;
      case '--no-html': a.noHtml = true; break;
      case '--summary': a.summary = true; break;
      case '--open': a.open = true; break;
      case '-h': case '--help': console.log(HELP); process.exit(0);
      default: fail(`未知参数: ${k}\n\n${HELP}`);
    }
  }
  return a;
}

function fail(msg: string): never { process.stderr.write(msg + '\n'); process.exit(2); }

function parseDay(s: string): number {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!m) fail(`日期格式应为 YYYY-MM-DD: ${s}`);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

async function cachedCollect(c: Collector,t: Tool,runner:()=>unknown,args:any,extra:string[]) {
  const file=path.join(OUT_DIR,'cache',t+'.json');let old:any=null;
  try{old=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
  const context=digest({version:VERSION,sourceParents:(old?.roots||[]).map((r:string)=>{try{return [path.dirname(r),fs.readdirSync(path.dirname(r)).sort()];}catch{return [r,'missing'];}}),since:c.since,until:c.until,extra,env:Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(CODEX_HOME|CLAUDE_CONFIG_DIR|XDG_DATA_HOME|.*_HOME|.*_CODING_AGENT_DIR)$/.test(k))),homeDirs:fs.readdirSync(HOME).filter(n=>/^\.(claude|codex|kimi|pi|omp|hermes|workbuddy|codebuddy|qoder|openclaw|zcode)/.test(n)).sort()});
  const keys=['sessions','rows','calls','cmds','titles','edits','sessionMeta','errorEvidence'];
  if(!args.noCache&&old&&old.context===context&&old.roots?.length&&old.manifest===fileManifest(old.roots)){
    for(const k of keys)for(const [key,value]of old.maps[k]||[])(c as any)[k].set(key,value);
    c.sources[t]=old.source;for(const k of ['readErrors','malformedLines','inferredCalls']) QUALITY[k]+=old.counters?.[k]||0;QUALITY.cachedSources++;return;
  }
  const before=old?.roots?.length?fileManifest(old.roots):null;
  const counters={...QUALITY};QUALITY.scannedSources++;await runner();
  const roots=[...c.sources[t].paths,...extra];
  if(t==='codex')for(const root of c.sources[t].paths)roots.push(path.join(path.dirname(root),'session_index.jsonl'));
  if(!roots.length||c.sources[t].errors.length)return;
  const maps:any={};for(const k of keys)maps[k]=[...(c as any)[k]].filter(([key]:any)=>key.startsWith(t+'\0'));
  const manifest=fileManifest(roots);
  const stable=before && before===manifest;
  atomicJson(file,{context,roots,manifest:stable?manifest:'needs-stable-rescan',source:c.sources[t],maps,counters:Object.fromEntries(['readErrors','malformedLines','inferredCalls'].map(k=>[k,QUALITY[k]-counters[k]]))});
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if(args.checkReport&&!args.from.length&&fs.existsSync(path.join(OUT_DIR,'usage.json')))args.from.push(path.join(OUT_DIR,'usage.json'));
  let since: number | null = null, until: number | null = null;
  if (args.days > 0) { const t = new Date(); t.setHours(0, 0, 0, 0); t.setDate(t.getDate() - args.days + 1); since = t.getTime(); }
  if (args.since) since = parseDay(args.since);
  if (args.until) until = parseDay(args.until) + 86400000;
  const extra = Object.fromEntries(TOOLS.map((t) => [t, [] as string[]])) as Record<Tool, string[]>;
  for (const spec of args.paths) {
    const i = spec.indexOf('=');
    const tool = spec.slice(0, i) as Tool;
    if (i < 1 || !TOOLS.includes(tool)) fail(`--path 格式应为 TOOL=DIR: ${spec}`);
    extra[tool].push(expandHome(spec.slice(i + 1)));
  }

  let payload: Payload;
  const th = loadThemeFiles(args.themes);
  if (th.themes.length) process.stderr.write(`[主题       ] 已加载 ${th.themes.length} 个自定义主题 / 模板\n`);
  for (const e of th.errors) process.stderr.write(`    ! 主题文件 ${e}\n`);
  if (args.from.length) {
    payload = loadPayloads(args.from);
    (payload as any).themes = th.themes;
  } else {
  const c = new Collector(since, until);
  const runners: Record<Tool, () => unknown> = {
    claude: () => collectClaude(c, extra.claude),
    codex: () => collectCodexParallel(c, extra.codex),
    opencode: () => collectOpencode(c, extra.opencode),
    zcode: () => collectZcode(c, extra.zcode),
    pi: () => collectPiLike(c, 'pi', extra.pi),
    omp: () => collectPiLike(c, 'omp', extra.omp),
    qoder: () => collectQoder(c, extra.qoder),
    workbuddy: () => collectWorkbuddy(c, extra.workbuddy),
    kimi: () => collectKimi(c, extra.kimi),
    openclaw: () => collectPiLike(c, 'openclaw', extra.openclaw),
    hermes: () => collectHermes(c, extra.hermes),
  };
  const t0 = Date.now(), absent: string[] = [];
  for (const t of args.tools) {
    const t1 = Date.now();
    try { await cachedCollect(c,t,runners[t],args,extra[t]); } catch (e) { c.sources[t].errors.push(`${(e as Error).name}: ${(e as Error).message}`); }
    const s = c.sources[t];
    if (!s.calls && !s.toolCalls && !s.errors.length) { absent.push(TOOL_LABEL[t]); continue; }  // 本机没有这个工具的数据：不输出、报告里也不展示
    const state = `${s.files} 个文件, ${s.calls} 次调用`;
    process.stderr.write(`[${TOOL_LABEL[t].padEnd(11)}] ${state}  (${((Date.now() - t1) / 1000).toFixed(1)}s)\n`);
    for (const e of s.errors) process.stderr.write(`    ! ${e}\n`);
  }

  if (absent.length) process.stderr.write(`[未检测到   ] ${absent.join('、')}（本机没有数据，报告中不展示）\n`);
  const sinceLabel = since ? dayKey(new Date(since)) : null;
  payload = buildPayload(c, new Pricing(args.pricing || null, args.rate || null), args.tools, { since: sinceLabel, until: args.until || null }, th.themes);
  process.stderr.write(`扫描完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s，聚合行 ${payload.rows.length}\n`);
  }

  (payload as any).skillVersion=VERSION;
  const mappings = args.projectMap ? JSON.parse(fs.readFileSync(args.projectMap,'utf8')) : {};
  const mapped = payload.projects.map(p=>canonicalProject(p,mappings));
  const unique=[...new Set(mapped)];for(const ss of payload.sessions)ss[2]=unique.indexOf(mapped[ss[2] as number]);payload.projects=unique;
  (payload as any).taskGroups=taskGroups(payload);
  (payload as any).diagnostics=buildDiagnostics(payload);
  if(args.compare)(payload as any).comparison=compareSnapshots(payload,loadPayloads([args.compare]));
  const rFile = reportPath(args.report || null), raw = readReportRaw(rFile);
  if (args.role) (payload as any).role = args.role;
  const check = args.noReport ? null : checkReport(raw.r, payload, rFile, raw.err, args.facts || FACTS_FILE);
  if(!args.noReport)(payload as any).reportBase = raw.r?.analysisBase || (payload as any).reportBase || insightsFromPayload(payload);
  else delete (payload as any).reportBase;
  if (args.checkReport) { const c2 = check || checkReport(raw.r, payload, rFile, raw.err, args.facts || FACTS_FILE); printReportCheck(c2); process.exitCode = c2.state === 'ok' || c2.state === 'stale' ? 0 : 1; return; }
  // 第 1 步：不带 --open / --serve 运行时，总是重新导出数据包（旧报告随之失效，必须按新数据重新分析）
  const scanStep = !args.from.length;
  if (scanStep && !args.facts) args.facts = FACTS_FILE;
  // 未通过校验的报告不进看板，看板改用规则估算并提示原因；过期的报告照常显示，但会提示需要更新
  (payload as any).report = check && check.state === 'invalid' ? null : loadReport(args.report || null, args.noReport);
  if (check && check.state === 'invalid') process.stderr.write(`[报告       ] Agent 报告未通过校验（${check.errors.length} 项），看板暂用规则估算；运行 --check-report 查看详情\n`);
  if (check) (payload as any).reportStatus = { state: check.state, errors: check.errors.length, reasons: (check.errors.length ? check.errors : check.warnings).slice(0, 3), ageDays: check.ageDays };
  if (args.role) (payload as any).role = args.role;
  // --tone 只决定看板语气开关与 Markdown 的默认值，不改报告和数据
  if (args.tone) (payload as any).toneDefault = args.tone;
  if (args.facts) {
    fs.mkdirSync(path.dirname(args.facts), { recursive: true });
    const facts = buildFacts(payload);
    const old: any = readFacts(args.facts);
    if (!old || old.factsHash !== facts.factsHash) atomicJson(args.facts, facts);
    console.log(`分析数据包: ${args.facts}`);
  }
  if (scanStep) atomicJson(path.join(OUT_DIR,'usage.json'),payload);
  if (args.json) {
    fs.mkdirSync(path.dirname(args.json), { recursive: true });
    fs.writeFileSync(args.json, JSON.stringify(payload));
    console.log(`JSON: ${args.json}`);
  }
  if (!args.noHtml) {
    const data = JSON.stringify(payload).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, DASHBOARD_HTML.replace('/*__INSIGHTS' + '_JS__*/', () => INSIGHTS_JS).replace('/*__REPORT_RESOLVER__*/', () => resolveReport.toString()+'\n'+diagnosticView.toString()+'\n'+diagnosticPrompt.toString()).replace('__TOKEN_USAGE_DATA__', () => data));
    writeSourcePages(payload,args.out);
    console.log(`看板: ${args.out}`);
  }
  if (args.shareOut) {
    const data = JSON.stringify(redactPayload(payload)).replace(/<\//g,'<\\/');
    fs.mkdirSync(path.dirname(args.shareOut),{recursive:true});
    fs.writeFileSync(args.shareOut,DASHBOARD_HTML.replace('/*__INSIGHTS'+'_JS__*/',()=>INSIGHTS_JS).replace('/*__REPORT_RESOLVER__*/',()=>resolveReport.toString()+'\n'+diagnosticView.toString()+'\n'+diagnosticPrompt.toString()).replace('__TOKEN_USAGE_DATA__',()=>data));
    console.log('匿名分享版: '+args.shareOut);
  }
  if (args.md) {
    const md = buildMarkdown(payload);
    if (args.md === '-') console.log(md); else { fs.mkdirSync(path.dirname(args.md), { recursive: true }); fs.writeFileSync(args.md, md); console.log(`Markdown 报告: ${args.md}`); }
  }
  if ((args.summary || args.noHtml) && args.md !== '-') printSummary(payload);
  if (args.md !== '-') {
    const after = args.facts ? checkReport(readReportRaw(rFile).r, payload, rFile, null, args.facts) : check;
    if (scanStep || (!args.open && !args.serve)) printFlow(after, 'scan');
  }
  if (!args.noHtml && (args.serve || args.open)) {
    // 第 4 步门禁：前 3 步没走完（数据包缺失或过期、报告没按最新数据包写、校验未通过）就不打开看板
    // Viewing never requires an Agent report.
    if (args.open && !args.serve && hasGui()) openInBrowser(args.out);
    else {
      if (args.open && !args.serve) console.log('\n未检测到图形界面（SSH 会话或无桌面环境），改为启动本地服务。');
      await serveDashboard(args.out, args.host, args.port);
    }
  }
}

// ================================================================ 看板模板（原生 HTML + SVG，无外部资源）

const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Token 用量看板</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23111'/%3E%3Cpath d='M9 22V14M16 22V9M23 22v-5' stroke='%233b82f6' stroke-width='3.2' stroke-linecap='round'/%3E%3C/svg%3E">
<style>
:root{
  --bg:#0c0c0d;--card:#131314;--card-2:#171718;--line:#242426;--line-2:#1c1c1e;
  --text:#f4f4f5;--muted:#a1a1aa;--dim:#6b6b73;--accent:#3b82f6;--accent-2:#60a5fa;
  --cell:#1d1d20;--cell-future:#161618;--wm:rgba(255,255,255,.045);--seg:#0f0f10;--seg-on:#1a1a1c;
  --heat-lo:30,58,110;--heat-hi:96,165,250;--grid:#1f1f22;--tip:#1b1b1d;--danger:#f87171;
  color-scheme:dark;
}
:root[data-theme="light"]{
  --bg:#f6f6f7;--card:#ffffff;--card-2:#fbfbfc;--line:#e6e6e9;--line-2:#efeff1;
  --text:#18181b;--muted:#52525b;--dim:#8b8b94;--accent:#2563eb;--accent-2:#3b82f6;
  --cell:#ececef;--cell-future:#f4f4f6;--wm:rgba(0,0,0,.04);--seg:#f1f1f3;--seg-on:#ffffff;
  --heat-lo:191,219,254;--heat-hi:29,78,216;--grid:#efeff1;--tip:#ffffff;
  color-scheme:light;
}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--text)}
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.num{font-variant-numeric:tabular-nums}
.wrap{max-width:1240px;margin:0 auto;padding:28px 24px 64px}
button,select,input{font:inherit;color:inherit}
button{cursor:pointer}

/* header */
.top{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.top h1{font-size:28px;font-weight:500;margin:0;letter-spacing:.2px}
.top .sub{color:var(--dim);margin-top:2px}
.actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;max-width:100%}
.seg{display:inline-flex;background:var(--seg);border:1px solid var(--line);border-radius:12px;padding:4px;gap:2px}
.seg button{border:1px solid transparent;background:none;color:var(--muted);padding:6px 16px;border-radius:9px;white-space:nowrap;transition:color .15s,background .15s}
.seg button:hover{color:var(--text)}
.seg button.on{background:var(--seg-on);border-color:var(--line);color:var(--text)}

/* filters */
.filters{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 20px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:10px 12px;margin-bottom:10px}
.f-tools{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
.f-label{color:var(--dim);font-size:12.5px;padding-left:4px;white-space:nowrap}
.chips{display:flex;flex-wrap:wrap;gap:5px}
.chip{display:inline-flex;align-items:center;gap:7px;border:1px solid transparent;background:var(--seg);border-radius:9px;padding:5px 9px;color:var(--muted);font-size:13px;transition:background .15s,color .15s,border-color .15s}
.chip .dot{width:7px;height:7px;border-radius:50%}
.chip .v{color:var(--dim);font-size:11.5px}
.chip:hover{color:var(--text)}
.chip.on{background:color-mix(in srgb,var(--c) 14%,var(--card));border-color:color-mix(in srgb,var(--c) 32%,transparent);color:var(--text)}
.chip.on .v{color:var(--muted)}
.chip:not(.on) .dot{background:var(--dim)!important}
.f-selects{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sel-wrap{display:flex;align-items:center;background:var(--seg);border:1px solid var(--line);border-radius:9px;padding-left:10px;min-width:0}
.sel-wrap:focus-within{border-color:var(--accent)}
.sel-wrap span{color:var(--dim);font-size:12.5px;white-space:nowrap}
.sel{background-color:transparent;border:none;border-radius:9px;padding:6px 28px 6px 8px;width:140px;max-width:100%;min-width:0;appearance:none;outline:none;font-size:13px;cursor:pointer;background-image:linear-gradient(45deg,transparent 50%,var(--dim) 50%),linear-gradient(135deg,var(--dim) 50%,transparent 50%);background-position:calc(100% - 15px) 52%,calc(100% - 10px) 52%;background-size:5px 5px;background-repeat:no-repeat}
.sel option{background:var(--card);color:var(--text)}
.spacer{flex:1}

/* cards */
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius,18px);padding:28px 32px;position:relative;overflow:hidden}
.grid-2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
section{margin-bottom:20px}
.kpi{min-height:228px;display:flex;flex-direction:column}
.kpi .label{color:var(--muted);font-size:17px}
.kpi .big{font-size:76px;font-weight:300;letter-spacing:-1px;line-height:1;margin-top:auto;margin-bottom:22px;position:relative}
.kpi .foot{color:var(--dim);font-size:13px;position:relative;display:flex;gap:18px;flex-wrap:wrap}
.kpi .foot b{color:var(--muted);font-weight:500}
.kpi .wm{position:absolute;right:-30px;top:-20px;width:300px;height:300px;color:var(--wm);pointer-events:none}
.card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:22px}
.card-head h2{font-size:22px;font-weight:500;margin:0}
.card-head .sub{color:var(--dim);margin-top:4px}
.card-head.sm h2{font-size:17px}

.mini{display:grid;grid-template-columns:repeat(6,1fr);gap:0;padding:0}
.mini>div{padding:18px 22px;border-left:1px solid var(--line-2)}
.mini>div:first-child{border-left:none}
.mini .l{color:var(--dim);font-size:13px}
.mini .v{font-size:22px;margin-top:4px}
.mini .s{color:var(--dim);font-size:12px}

/* heatmap */
.heat-wrap{overflow-x:auto;scrollbar-width:thin;padding-bottom:4px}
#heat{display:block}
.heat-box{display:block}
.recent{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin-top:18px}
.rc-row{background:var(--card-2);border:1px solid var(--line-2);border-radius:12px;padding:12px 14px;min-width:0}
.rc-row .l{color:var(--dim);font-size:12.5px}
.rc-row .v{font-size:20px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rc-row small{display:block;color:var(--dim);font-size:11.5px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.up{color:#10b981}.down{color:#f43f5e}
@media (max-width:980px){.recent{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:720px){.recent{grid-template-columns:repeat(2,minmax(0,1fr))}}
#heat .c{cursor:pointer;transition:opacity .12s}
#heat .c:hover{stroke:var(--muted);stroke-width:1.2}
.heat-foot{display:flex;justify-content:space-between;align-items:center;margin-top:18px;color:var(--muted);flex-wrap:wrap;gap:10px}
.heat-foot .hint{display:flex;gap:8px;align-items:center;font-size:15px}
.legend-grad{display:flex;align-items:center;gap:10px;font-size:14px}
.legend-grad i{display:block;width:150px;height:10px;border-radius:6px}
.legend-grad .lg-step{display:inline-block;width:12px;height:12px;border-radius:3px;margin:0 -3px}
.divider{height:1px;background:var(--line);margin:26px 0}

.day{margin-top:22px;border:1px solid var(--line);border-radius:14px;background:var(--card-2);padding:20px 22px;animation:fade .2s ease}
@keyframes fade{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
.day-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.day-head h3{margin:0;font-size:17px;font-weight:500}
.day-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:22px}
.day-grid h4{margin:0 0 8px;font-size:13px;font-weight:500;color:var(--dim)}

.shares{display:grid;grid-template-columns:repeat(3,1fr);gap:40px}
.shares .l{color:var(--muted);margin-bottom:12px}
.sbar{display:flex;gap:3px;height:10px}
.sbar i{display:block;height:100%;border-radius:3px;min-width:3px}
.sbar i:first-child{border-top-left-radius:6px;border-bottom-left-radius:6px}
.sbar i:last-child{border-top-right-radius:6px;border-bottom-right-radius:6px}
.slegend{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:12px;color:var(--muted);font-size:13px}
.slegend span{display:inline-flex;align-items:center;gap:6px;max-width:100%}
.slegend span em{font-style:normal;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}
.slegend b{font-weight:500;color:var(--dim)}
.dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}

.stats5{display:grid;grid-template-columns:repeat(5,1fr);gap:16px}
.stats5 .l{color:var(--dim);font-size:14px}
.stats5 .v{font-size:22px;margin-top:4px}
.stats5 .s{color:var(--dim);font-size:13px;margin-top:2px}

/* trend */
#trend{position:relative;height:320px}
#trend svg{display:block;width:100%;height:100%}
.axis text{fill:var(--dim);font-size:12px}
.tlegend{display:flex;flex-wrap:wrap;gap:10px 22px;border-top:1px solid var(--line);margin:18px -32px -28px;padding:18px 32px}
.tlegend span{display:inline-flex;align-items:center;gap:8px;color:var(--muted)}
.tlegend i{width:12px;height:12px;border-radius:3px}
.tlegend b{font-weight:500;color:var(--text)}

/* bars list */
.bars{display:flex;flex-direction:column;gap:12px}
.bar-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;cursor:pointer}
.bar-row .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bar-row .n small{color:var(--dim);margin-left:6px}
.bar-row .v{color:var(--muted)}
.bar-row .track{grid-column:1/-1;height:6px;border-radius:4px;background:var(--cell);overflow:hidden}
.bar-row .track i{display:block;height:100%;border-radius:4px}
.bar-row:hover .n{color:var(--accent-2)}

#hours svg{display:block;width:100%;height:auto}

/* tables */
.tbl-wrap{overflow-x:auto;margin:0 -8px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:10px 8px;text-align:right;white-space:nowrap}
th{color:var(--dim);font-weight:500;border-bottom:1px solid var(--line);cursor:pointer;user-select:none}
th:hover{color:var(--text)}
th.l,td.l{text-align:left}
td{border-bottom:1px solid var(--line-2);color:var(--muted)}
td.t{color:var(--text)}
tr:hover td{background:var(--card-2)}
.pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;background:var(--cell);color:var(--muted);font-size:12px;margin-right:4px}
.ttl{max-width:340px;overflow:hidden;text-overflow:ellipsis;display:inline-block;vertical-align:bottom;color:var(--text)}
.sid{color:var(--dim);font-size:11px;display:block}
.pct{display:inline-flex;align-items:center;gap:8px}
.pct i{display:inline-block;height:4px;border-radius:2px;background:var(--accent)}
.tools-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.search{background:var(--seg);border:1px solid var(--line);border-radius:10px;padding:8px 12px;min-width:240px;outline:none}
.search:focus{border-color:var(--accent)}
.pager{display:flex;justify-content:space-between;align-items:center;margin-top:14px;color:var(--dim);font-size:13px}

footer{color:var(--dim);font-size:12.5px;margin-top:28px;line-height:1.8}
footer code{background:var(--cell);padding:1px 6px;border-radius:5px}
footer .src{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:4px 24px;margin:8px 0 14px}
footer .src div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ok{color:#34d399}.miss{color:var(--dim)}

.tip{position:fixed;z-index:50;pointer-events:none;background:var(--tip);border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:12.5px;box-shadow:0 10px 30px rgba(0,0,0,.35);opacity:0;transition:opacity .1s;max-width:320px}
.tip .h{color:var(--text);font-weight:500;margin-bottom:4px}
.tip .r{display:flex;justify-content:space-between;gap:18px;color:var(--muted)}
.tip .r span:first-child{display:inline-flex;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.empty{color:var(--dim);padding:30px 0;text-align:center}

.stats4{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:26px}
.stats4 .l{color:var(--dim);font-size:14px}
.stats4 .v{font-size:22px;margin-top:4px}
.stats4 .s{color:var(--dim);font-size:13px;margin-top:2px}
.h4{margin:0 0 14px;font-size:14px;font-weight:500;color:var(--muted);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.h4 .lg{display:flex;gap:12px;font-weight:400;color:var(--dim);font-size:12.5px;flex-wrap:wrap}
.h4 .lg span{display:inline-flex;align-items:center;gap:5px}
.bar-row.focus .n{color:var(--accent-2)}
.bad{color:var(--danger);font-style:normal}
.grid-2.inner{gap:40px}
.tbl-head{display:flex;justify-content:space-between;align-items:baseline;margin:26px 0 6px;gap:10px;flex-wrap:wrap}
.tbl-head h4{margin:0;font-size:14px;font-weight:500;color:var(--muted)}
.tbl-head span{color:var(--dim);font-size:12.5px}
.rate{display:inline-flex;align-items:center;gap:8px}
.rate i{display:inline-block;width:56px;height:5px;border-radius:3px;background:rgba(244,63,94,.55);overflow:hidden}
.rate b{display:block;height:100%;background:#10b981}
.code-row{display:grid;grid-template-columns:44px minmax(0,1fr) auto;gap:10px;align-items:center;padding:7px 0;border-bottom:1px solid var(--line-2)}
.code-row .n{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.code-row .n small{color:var(--dim);margin-left:6px}
.code-row .v{color:var(--muted)}
.code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;text-align:center;padding:2px 0;border-radius:6px;background:rgba(244,63,94,.14);color:#f87171}
.code.benign{background:var(--cell);color:var(--dim)}
code.cmd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.by-tool{display:flex;flex-wrap:wrap;gap:6px;margin:-10px 0 24px}
.by-tool .pill b{font-weight:500;color:var(--text)}
.chk{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:13px;cursor:pointer}
.head-tools{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.modal{position:fixed;inset:0;z-index:40;background:rgba(0,0,0,.62);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:24px}
.modal[hidden]{display:none}
.share-box{background:var(--card);border:1px solid var(--line);border-radius:20px;width:min(1120px,100%);height:min(860px,calc(100vh - 48px));display:grid;grid-template-columns:minmax(0,1fr) 360px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.45)}
.share-preview{background:var(--bg);padding:28px;overflow:auto;display:flex;justify-content:center;align-items:flex-start}
.share-canvas{width:100%;max-width:470px;height:auto;border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,.35);display:block}
.share-side{padding:24px;overflow:auto;display:flex;flex-direction:column;gap:18px;border-left:1px solid var(--line)}
.side-head{display:flex;justify-content:space-between;align-items:center}
.side-head h3{margin:0;font-size:19px;font-weight:500}
.field{display:flex;flex-direction:column;gap:8px;font-size:13px;color:var(--dim)}
.field input[type=text]{background:var(--seg);border:1px solid var(--line);border-radius:10px;padding:9px 12px;outline:none;font-size:14px;color:var(--text)}
.field input[type=text]:focus{border-color:var(--accent)}
.thumbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(66px,1fr));gap:8px}
.thumb{border:2px solid transparent;border-radius:12px;background:none;padding:3px;display:flex;flex-direction:column;align-items:center;gap:4px;color:var(--muted);font-size:12px}
.thumb canvas{width:100%;height:auto;border-radius:8px;display:block}
.thumb.on{border-color:var(--accent);color:var(--text)}
.secs{display:grid;grid-template-columns:1fr 1fr;gap:8px 10px}
.share-note{font-size:12.5px;color:var(--dim)}
.toast{position:fixed;left:50%;bottom:32px;transform:translate(-50%,16px);background:var(--text);color:var(--bg);padding:10px 16px;border-radius:10px;opacity:0;transition:opacity .2s,transform .2s;z-index:60;pointer-events:none;font-size:14px}
.toast.on{opacity:1;transform:translate(-50%,0)}
.notice{display:flex;gap:8px;align-items:flex-start;color:var(--dim);font-size:12.5px;border:1px dashed var(--line);border-radius:10px;padding:8px 12px;margin:-4px 0 16px}
.notice svg{flex:none;margin-top:2px}
.foot-note{color:var(--muted);margin-bottom:10px}
.tabs{position:sticky;top:0;z-index:20;display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;margin:0 0 20px;padding-top:6px;background:var(--bg);border-bottom:1px solid var(--line)}
.tabs::-webkit-scrollbar{display:none}
.tabs button{border:none;background:none;color:var(--muted);padding:10px 16px;border-bottom:2px solid transparent;white-space:nowrap;font-size:15px;margin-bottom:-1px}
.tabs button:hover{color:var(--text)}
.tabs button.on{color:var(--text);border-bottom-color:var(--accent);font-weight:500}
.tabs .cnt{color:var(--dim);font-size:12px;margin-left:6px;font-weight:400}
.tab-panel[hidden]{display:none}
.score-wrap{display:flex;gap:36px;align-items:center}
.ring{flex:none}
.ring-score{font-size:46px;font-weight:300;fill:var(--text)}
.ring-grade{font-size:15px;fill:var(--muted)}
.score-info{min-width:0}
.score-info .kicker{color:var(--dim);font-size:13px}
.score-info h2{margin:6px 0 8px;font-size:26px;font-weight:500}
.score-info p{margin:0 0 12px;color:var(--muted);line-height:1.7}
.score-info .tags{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}
.score-info .tags .pill{background:color-mix(in srgb,var(--accent) 14%,var(--card));color:var(--text);padding:3px 10px}
.facts{display:flex;flex-wrap:wrap;gap:6px 22px;color:var(--dim);font-size:13px}
.facts b{color:var(--text);font-weight:500;margin-left:4px}
.dims{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.dims .card{padding:20px 22px}
.dim-head{display:flex;justify-content:space-between;align-items:baseline}
.dim-head span{font-size:15px}
.dim-head small{color:var(--dim);font-size:12px;margin-left:8px}
.dim-head b{font-size:30px;font-weight:400}
.dim-bar{height:6px;border-radius:4px;background:var(--cell);margin:10px 0 12px;overflow:hidden}
.dim-bar i{display:block;height:100%;border-radius:4px}
.dim-val{font-size:13px;color:var(--text)}
.dim-desc{font-size:12.5px;color:var(--dim);margin-top:4px}
.ins-grid{align-items:start}
.ins-list{display:flex;flex-direction:column}
.ins-item{display:flex;gap:12px;padding:12px 0;border-bottom:1px solid var(--line-2);line-height:1.65}
.ins-item:last-child{border-bottom:none}
.ins-icon{flex:none;width:26px;height:26px;border-radius:8px;display:grid;place-items:center;background:var(--cell);color:var(--accent-2);font-size:13px}
.lvl{flex:none;min-width:34px;height:24px;padding:0 6px;border-radius:8px;display:grid;place-items:center;font-size:11.5px;color:var(--lc);background:color-mix(in srgb,var(--lc) 16%,transparent)}
.ins-title{color:var(--text)}
.ins-title em{font-style:normal;font-size:11.5px;color:var(--dim);border:1px solid var(--line);border-radius:5px;padding:0 5px;margin-left:8px}
.ins-detail{color:var(--dim);font-size:12.5px}
.ins-advice{color:var(--muted);font-size:13px;margin-top:2px}
.rules summary{cursor:pointer;color:var(--muted)}
.ins-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.ins-bar .hint{color:var(--dim);font-size:12.5px;line-height:1.7}
.ins-bar .hint b{color:var(--muted);font-weight:500}
.ins-bar .tip-card{flex:1;border:1px dashed var(--line);border-radius:12px;padding:10px 14px;color:var(--muted);font-size:13px;line-height:1.7}
.ins-bar .tip-card.warn{border-style:solid;border-color:color-mix(in srgb,#f59e0b 45%,var(--line));background:color-mix(in srgb,#f59e0b 7%,transparent);flex-basis:100%}
.ins-bar .tip-card code{background:var(--cell);padding:1px 6px;border-radius:5px}
.roast-banner{border:1px solid color-mix(in srgb,#f97316 40%,var(--line));background:color-mix(in srgb,#f97316 8%,transparent);border-radius:14px;padding:14px 18px;margin-bottom:18px}
.roast-banner .rb-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:6px}
.roast-banner .rb-kicker{font-size:12.5px;color:#f97316;font-weight:600}
.roast-banner .pill{background:color-mix(in srgb,#f97316 14%,var(--card));color:var(--text);padding:2px 10px}
.roast-banner .rb-head{font-size:19px;line-height:1.6;color:var(--text)}
.rb-ev{color:var(--dim);font-size:12px;margin-top:4px}
.roast-card .ins-icon{color:#f97316}
.tone-seg{align-items:center}.tone-seg>span{color:var(--dim);font-size:12.5px;padding:0 6px}
.agent-tag{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--accent-2);border:1px solid color-mix(in srgb,var(--accent) 40%,var(--line));border-radius:999px;padding:2px 10px}
.flu{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:12px}
.flu>div{background:var(--card-2);border:1px solid var(--line-2);border-radius:12px;padding:12px 14px}
.flu .fh{display:flex;justify-content:space-between;align-items:baseline;font-weight:600}.flu .fh b{font-size:22px;font-weight:500}
.flu .fs{color:var(--muted);font-size:12.5px;margin-top:6px;line-height:1.6}.flu .fd{color:var(--dim);font-size:12px;margin-top:4px;line-height:1.6}
@media (max-width:900px){.flu{grid-template-columns:repeat(2,minmax(0,1fr))}}
.ax-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-bottom:16px}@media (max-width:900px){.ax-grid{grid-template-columns:1fr}}
.ax-item{padding:10px 0;border-top:1px solid var(--line-2)}.ax-item:first-child{border-top:0}
.ax-item b{display:block;margin-bottom:4px}.ax-item p{margin:0;color:var(--muted);font-size:13px;line-height:1.7}
.ax-prompt{margin-top:6px;display:flex;gap:8px;align-items:flex-start;background:var(--cell);border-radius:8px;padding:8px 10px;font-size:12.5px;color:var(--muted);line-height:1.6}
.ax-prompt code{flex:1;white-space:pre-wrap;font-family:inherit}.ax-prompt .btn{flex:none}
.ax-style{color:var(--muted);font-size:13.5px;line-height:1.85;margin:0}
.ins-notes{color:var(--dim);font-size:12.5px;margin:-6px 2px 18px;line-height:1.8}
.badge-sum{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.tchip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:var(--seg);border:1px solid var(--line);font-size:12.5px;color:var(--muted)}
.tchip i{width:12px;height:12px;border-radius:50%;display:inline-block}
.soon{display:flex;flex-wrap:wrap;gap:8px;margin:-6px 0 18px}
.soon:empty{display:none}
.soon .lbl{color:var(--dim);font-size:12.5px;align-self:center;margin-right:2px}
.soon .pill{background:color-mix(in srgb,var(--accent) 12%,var(--card));color:var(--text)}
.lv-grid{align-items:stretch}
.lv-card{display:flex;flex-direction:column;justify-content:center;gap:10px}
.lv-top{display:flex;align-items:center;gap:18px}
.lv-num{width:84px;height:84px;border-radius:22px;display:grid;place-items:center;background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 80%,#000),var(--accent));color:#fff;font-size:30px;font-weight:600;flex:none;box-shadow:0 8px 24px color-mix(in srgb,var(--accent) 35%,transparent)}
.lv-num small{display:block;font-size:11px;font-weight:500;opacity:.85;text-align:center;margin-top:-18px}
.lv-rank{font-size:24px;font-weight:500}
.lv-xp{color:var(--muted);font-size:13px;margin-top:2px}
.lv-bar{height:8px;border-radius:5px;background:var(--cell);overflow:hidden}
.lv-bar i{display:block;height:100%;border-radius:5px;background:linear-gradient(90deg,var(--accent),#A66CFF)}
.lv-foot{display:flex;justify-content:space-between;color:var(--dim);font-size:12px}
.lv-rule{color:var(--dim);font-size:12px}
.challenges{display:flex;flex-direction:column;gap:10px}
.ch{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:4px 10px;align-items:center}
.ch .ic{font-size:18px}
.ch .nm{font-size:13.5px}
.ch .vl{color:var(--muted);font-size:12.5px}
.ch .bar{grid-column:2/-1;height:5px;border-radius:3px;background:var(--cell);overflow:hidden}
.ch .bar i{display:block;height:100%;background:var(--accent);border-radius:3px}
.ch.done .nm::after{content:' ✓ 已完成';color:#10b981;font-size:12px}
.ch.done .bar i{background:#10b981}
.series-head{display:flex;justify-content:space-between;align-items:baseline;margin:22px 0 10px}
.series-head h4{margin:0;font-size:15px;font-weight:500}
.series-head span{color:var(--dim);font-size:12.5px}
.bd-unlock{font-size:11px;color:var(--dim);margin-left:auto}
.badges{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px}
.bd{background:var(--card-2);border:1px solid var(--line-2);border-radius:16px;padding:16px;display:flex;gap:14px;align-items:flex-start;min-width:0}
.bd.t4{border-color:color-mix(in srgb,#A66CFF 45%,var(--line))}
.bd.t3{border-color:color-mix(in srgb,#D4A017 40%,var(--line))}
.medal{width:60px;height:60px;border-radius:50%;flex:none;position:relative;display:grid;place-items:center}
.medal .ring{position:absolute;inset:0;border-radius:50%}
.medal .core{position:absolute;inset:5px;border-radius:50%;background:var(--card);display:grid;place-items:center;font-size:26px;line-height:1}
.t1 .medal .ring{background:linear-gradient(135deg,#8C4A1E,#D9955B 55%,#A8612A)}
.t2 .medal .ring{background:linear-gradient(135deg,#8A94A3,#E6EBF1 50%,#A9B2BF)}
.t3 .medal .ring{background:linear-gradient(135deg,#B8860B,#F7D774 50%,#C99A1E);box-shadow:0 0 14px rgba(247,215,116,.45)}
.t4 .medal .ring{background:conic-gradient(from 0deg,#FF5F6D,#FFC371,#47E5BC,#3FA9F5,#A66CFF,#FF5F6D);box-shadow:0 0 18px rgba(166,108,255,.5);animation:spin 8s linear infinite}
.t0 .medal .ring{border:2px dashed var(--line);background:none}
.t0 .medal .core{filter:grayscale(1);opacity:.45}
@keyframes spin{to{transform:rotate(360deg)}}
/* ================= 动效 ================= */
:root{--ease-out:cubic-bezier(.2,.8,.2,1);--ease-spring:cubic-bezier(.22,1,.36,1)}
@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes pop{0%{opacity:0;transform:scale(.86) translateY(8px)}70%{opacity:1;transform:scale(1.02)}100%{opacity:1;transform:none}}
@keyframes ringdraw{from{stroke-dashoffset:var(--c)}}
@keyframes flash{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--accent) 55%,transparent);border-color:var(--accent)}70%{box-shadow:0 0 0 10px transparent;border-color:var(--accent)}100%{box-shadow:0 0 0 0 transparent}}
@keyframes ripple{from{transform:translate(-50%,-50%) scale(0);opacity:.35}to{transform:translate(-50%,-50%) scale(1);opacity:0}}
@keyframes shimmer{from{transform:translateX(-120%) skewX(-18deg)}to{transform:translateX(220%) skewX(-18deg)}}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
.tab-panel.enter>*{animation:rise .5s var(--ease-out) both;animation-delay:calc(var(--i,0) * 55ms)}
.tab-panel.enter .dim-bar i,.tab-panel.enter .bd-bar i,.tab-panel.enter .lv-bar i,.tab-panel.enter .ch .bar i,.tab-panel.enter .sbar{transform-origin:left center;animation:grow .9s var(--ease-out) both;animation-delay:.18s}
.tab-panel.enter .badges .bd{animation:pop .55s var(--ease-out) both;animation-delay:calc(.12s + var(--j,0) * 28ms)}
.tab-panel.enter .flu>div,.tab-panel.enter .dims>.dim{animation:rise .5s var(--ease-out) both;animation-delay:calc(.1s + var(--j,0) * 60ms)}
.tab-panel.enter #heat{animation:fadeIn .8s ease both}
.ring circle.arc{animation:ringdraw 1.1s var(--ease-out) both;animation-delay:.15s}
.card{transition:transform .28s var(--ease-out),box-shadow .28s var(--ease-out),border-color .28s}
.bd{transition:transform .28s var(--ease-out),box-shadow .28s,border-color .28s}
.bd:hover{transform:translateY(-3px);box-shadow:0 12px 28px rgba(0,0,0,.22)}
.bd .medal{transition:transform .45s var(--ease-spring)}
.bd:hover .medal{transform:rotate(-8deg) scale(1.08)}
.t4 .medal{overflow:hidden}
.t4 .medal::after{content:'';position:absolute;inset:0;border-radius:50%;background:linear-gradient(90deg,transparent,rgba(255,255,255,.55),transparent);transform:translateX(-120%) skewX(-18deg);pointer-events:none}
.bd.t4:hover .medal::after{animation:shimmer .9s ease}
[data-jump]{cursor:pointer;position:relative}
.jump-block{overflow:hidden;transition:transform .28s var(--ease-out),box-shadow .28s var(--ease-out),border-color .28s,background .2s}
.jump-block:hover{transform:translateY(-3px);box-shadow:0 14px 34px rgba(0,0,0,.24);border-color:color-mix(in srgb,var(--accent) 45%,var(--line))}
.jump-block::after{content:'↗';position:absolute;top:10px;right:12px;font-size:13px;color:var(--accent);opacity:0;transform:translate(-4px,4px);transition:opacity .2s,transform .25s var(--ease-out);pointer-events:none}
.jump-block:hover::after{opacity:.9;transform:none}
.jump-inline{transition:color .15s,transform .2s var(--ease-out);border-radius:6px}
.jump-inline:hover{color:var(--text);transform:translateY(-1px)}
.jump-inline:hover em{text-decoration:underline;text-underline-offset:3px;text-decoration-color:var(--accent)}
.jump-block:active,.jump-inline:active{transform:scale(.98)}
.ripple{position:absolute;border-radius:50%;background:var(--accent);pointer-events:none;width:var(--d);height:var(--d);animation:ripple .6s ease-out forwards}
.flash{animation:flash 1.6s var(--ease-out)!important}
.tabs{position:sticky}
.tabs .ind{position:absolute;bottom:0;height:2px;background:var(--accent);border-radius:2px;transition:left .38s var(--ease-out);pointer-events:none}
.tabs.has-ind button.on{border-bottom-color:transparent}
.tabs button{transition:color .2s}
.num-roll{font-variant-numeric:tabular-nums}
::view-transition-old(root){animation:.22s ease both vtOut}
::view-transition-new(root){animation:.38s var(--ease-out) both vtIn}
@keyframes vtOut{to{opacity:0;transform:translateX(calc(var(--vt-dir,1) * -24px))}}
@keyframes vtIn{from{opacity:0;transform:translateX(calc(var(--vt-dir,1) * 24px))}}
/* ================= 统一控件体系 =================
   尺寸：常规 34px / 小号 28px；圆角：10px（小号 8px）；按下缩放 .97；键盘焦点统一描边。 */
[hidden]{display:none!important}
:root{--ctl-h:34px;--ctl-h-sm:28px;--ctl-r:10px;--ctl-r-sm:8px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:var(--ctl-h);padding:0 14px;border-radius:var(--ctl-r);border:1px solid var(--line);background:var(--card-2);color:var(--text);font-size:13.5px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;user-select:none;transition:background .15s,border-color .15s,color .15s,transform .12s,box-shadow .15s}
.btn:hover{border-color:color-mix(in srgb,var(--text) 28%,var(--line));background:color-mix(in srgb,var(--text) 5%,var(--card-2))}
.btn:active{transform:scale(.97)}
.btn:disabled,.btn[aria-disabled=true]{opacity:.4;cursor:not-allowed;transform:none}
.btn-sm{height:var(--ctl-h-sm);padding:0 10px;border-radius:var(--ctl-r-sm);font-size:12.5px}
.btn-primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-primary:hover{background:color-mix(in srgb,var(--accent) 88%,#fff);border-color:transparent}
.btn-ghost{background:transparent;border-color:transparent;color:var(--muted)}
.btn-ghost:hover{background:var(--seg);border-color:transparent;color:var(--text)}
.btn-danger{color:var(--danger)}
.btn-danger:hover{border-color:color-mix(in srgb,var(--danger) 45%,var(--line));background:color-mix(in srgb,var(--danger) 8%,var(--card-2))}
.btn.is-armed{background:var(--danger);border-color:var(--danger);color:#fff}
.btn.is-done{color:#10b981;border-color:color-mix(in srgb,#10b981 45%,var(--line))}
.btn.is-busy{pointer-events:none;opacity:.75}
.btn.is-busy::before{content:'';width:12px;height:12px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:spin .7s linear infinite}
.btn-icon{width:var(--ctl-h);padding:0;color:var(--muted)}
.btn-icon.btn-sm{width:var(--ctl-h-sm)}
.btn-icon svg{width:18px;height:18px}
.btn-icon.btn-sm svg{width:15px;height:15px}
.btn-icon:hover{color:var(--text)}
.btn-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.btns{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:auto}
.btns .btn-primary{grid-column:1/-1}
.btns .btn{height:40px}
.head-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pager .btn-row{margin-top:0}
.seg{border-radius:var(--ctl-r);padding:3px;gap:2px}
.seg button{height:var(--ctl-h-sm);padding:0 12px;border-radius:var(--ctl-r-sm);font-size:13px;transition:color .15s,background .15s,transform .12s}
.seg button:active,.chip:active,.swatch:active,.thumb:active{transform:scale(.97)}
.chip{height:var(--ctl-h-sm);padding:0 10px;border-radius:var(--ctl-r-sm)}
.sel-wrap{height:var(--ctl-h-sm);border-radius:var(--ctl-r-sm)}
.search,.field input[type=text],.code-in{border-radius:var(--ctl-r);border:1px solid var(--line);background:var(--seg);color:var(--text);outline:none;transition:border-color .15s,box-shadow .15s}
.search,.field input[type=text]{height:var(--ctl-h);padding:0 12px}
.search:focus,.field input[type=text]:focus,.code-in:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}
details>summary{list-style:none;display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--muted);user-select:none}
details>summary::-webkit-details-marker{display:none}
details>summary::before{content:'';width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .2s}
details[open]>summary::before{transform:rotate(45deg)}
details>summary:hover{color:var(--text)}
.btn:focus-visible,.seg button:focus-visible,.chip:focus-visible,.swatch:focus-visible,.thumb:focus-visible,.tabs button:focus-visible,summary:focus-visible,[data-jump]:focus-visible,.sel:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important}}
@media (prefers-reduced-motion:reduce){.t4 .medal .ring{animation:none}}
.bd-body{min-width:0;flex:1}
.bd-name{display:flex;align-items:center;gap:8px;font-size:15px;white-space:nowrap}
.tier{font-size:11.5px;padding:1px 8px;border-radius:999px;font-weight:500}
.t0 .tier{background:var(--cell);color:var(--dim)}
.t1 .tier{background:rgba(184,115,51,.18);color:#D9955B}
.t2 .tier{background:rgba(192,199,209,.18);color:var(--muted)}
.t3 .tier{background:rgba(212,160,23,.18);color:#D4A017}
.t4 .tier{background:linear-gradient(90deg,#FF5F6D,#FFC371,#47E5BC,#3FA9F5,#A66CFF);color:#fff}
.bd-val{font-size:13px;color:var(--text);margin-top:4px}
.bd-desc{font-size:12px;color:var(--dim);margin-top:2px}
.bd-bar{height:4px;border-radius:3px;background:var(--cell);margin-top:10px;overflow:hidden}
.bd-bar i{display:block;height:100%;border-radius:3px;background:var(--accent)}
.bd-next{font-size:11.5px;color:var(--dim);margin-top:4px}
.rules-body{color:var(--muted);font-size:13px;line-height:1.8;margin-top:10px}
.rules-body ul{margin:6px 0;padding-left:20px}
@media (max-width:980px){.dims{grid-template-columns:repeat(2,1fr)}}
@media (max-width:720px){.score-wrap{flex-direction:column;align-items:flex-start;gap:16px}.dims{grid-template-columns:1fr}}
.tt-row{cursor:pointer}
.sheet{background:var(--card);border:1px solid var(--line);border-radius:20px;width:min(580px,100%);max-height:calc(100vh - 48px);overflow:auto;padding:24px;display:flex;flex-direction:column;gap:18px;box-shadow:0 30px 80px rgba(0,0,0,.45)}
.swatches{display:grid;grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:10px}
.swatch{border:2px solid var(--line);border-radius:12px;background:none;padding:6px;display:flex;flex-direction:column;gap:6px;text-align:left;color:var(--muted);font-size:12.5px;min-width:0}
.swatch.on{border-color:var(--accent);color:var(--text)}
.sw-prev{display:block;height:64px;border-radius:8px;padding:9px}
.sw-prev i{display:flex;align-items:flex-end;gap:3px;height:100%;border-radius:6px;border:1px solid;padding:6px}
.sw-prev b{display:block;width:26px;height:6px;border-radius:3px;margin-right:auto;align-self:flex-start}
.sw-prev em{display:block;width:9px;height:9px;border-radius:2px}
.sw-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.editor{border:1px solid var(--line);border-radius:12px;padding:10px 14px}
.editor summary{cursor:pointer;color:var(--muted);font-size:13.5px}
.editor[open] summary{margin-bottom:12px}
.ed-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px}
.ed{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--muted);min-width:0}
.ed-wide{grid-column:1/-1}
.ed input[type=color]{width:42px;height:26px;border:1px solid var(--line);border-radius:6px;padding:0 2px;background:var(--seg);cursor:pointer;flex:none}
.ed input[type=text],.ed select{flex:1;max-width:70%;background:var(--seg);border:1px solid var(--line);border-radius:8px;padding:5px 8px;color:var(--text);min-width:0}
.ed input[type=range]{flex:1;max-width:70%;accent-color:var(--accent)}
.code-in{width:100%;background:var(--seg);border:1px solid var(--line);border-radius:10px;padding:8px 10px;color:var(--text);font:12px ui-monospace,Menlo,Consolas,monospace;resize:vertical;margin-top:10px}
.thumb{position:relative}
.thumb .badge{position:absolute;top:6px;right:6px;font-style:normal;font-size:10px;background:var(--accent);color:#fff;border-radius:4px;padding:0 4px}
.share-note code{background:var(--cell);padding:1px 5px;border-radius:4px}
@media (max-width:820px){
  .sheet{width:100%;max-height:100%;height:100%;border-radius:0}
  .modal{padding:0}
  .share-box{grid-template-columns:1fr;height:100%;border-radius:0;overflow:auto;display:block}
  .share-side{border-left:none;border-top:1px solid var(--line);overflow:visible}
  .share-preview{overflow:visible}
}
@media (max-width:980px){
  .stats4{grid-template-columns:repeat(2,1fr)}
  .mini{grid-template-columns:repeat(3,1fr)}
  .mini>div:nth-child(4){border-left:none}
  .mini>div:nth-child(n+4){border-top:1px solid var(--line-2)}
  .shares,.day-grid{grid-template-columns:1fr;gap:24px}
  .stats5{grid-template-columns:repeat(3,1fr)}
}
@media (max-width:720px){
  .wrap{padding:18px 16px 40px}
  .grid-2{grid-template-columns:1fr}
  .card{padding:22px 18px;border-radius:16px}
  .tlegend{margin:18px -18px -22px;padding:16px 18px}
  .kpi{min-height:170px}
  .kpi .big{font-size:52px}
  .actions{width:100%;justify-content:flex-end}
  #rangeSeg{flex:1 1 100%;order:2}
  #rangeSeg button{flex:1;padding:6px 0}
  .actions .btn-icon{order:1}
  .top{margin-bottom:12px}
  .filters{flex-direction:column;align-items:stretch}
  .f-selects{width:100%}
  .sel-wrap{flex:1 1 0}
  .sel{width:100%}
  .stats5{grid-template-columns:repeat(2,1fr)}
  .mini{grid-template-columns:repeat(2,1fr)}
  .mini>div:nth-child(odd){border-left:none}
  .mini>div:nth-child(4){border-left:1px solid var(--line-2)}
  .mini>div:nth-child(n+3){border-top:1px solid var(--line-2)}
  #trend{height:260px}
  .search{min-width:0;width:100%}
}
.diagnostics-card{padding:0}
.diag-panel>summary{list-style:none;display:flex;align-items:center;gap:16px;padding:22px 26px;cursor:pointer}
.diag-panel>summary::-webkit-details-marker,.diag-detail>summary::-webkit-details-marker{display:none}
.diag-panel>summary:hover{background:var(--card-2)}
.diag-panel summary:focus-visible,.diag-card a:focus-visible,.diag-card button:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:6px}
.diag-icon{display:grid;place-items:center;flex:0 0 40px;height:40px;border:1px solid var(--line);border-radius:12px;background:var(--card-2);color:var(--muted)}
.diag-icon svg{width:20px;height:20px}
.diag-heading{flex:1;min-width:0}
.diag-heading strong{display:block;font-size:16px;font-weight:550;color:var(--text)}
.diag-heading small{display:block;margin-top:3px;font-size:12px;color:var(--muted)}
.diag-summary-meta{display:flex;align-items:center;gap:16px;color:var(--muted);font-size:12px;white-space:nowrap}
.diag-summary-meta b{font-weight:550;color:var(--text)}
.diag-toggle{display:flex;align-items:center;gap:8px;color:var(--accent-2);font-size:12px;white-space:nowrap}
.diag-toggle svg{width:14px;height:14px;transition:transform .15s}
.diag-panel[open] .diag-toggle svg{transform:rotate(180deg)}
.diag-panel .diag-when-open,.diag-panel[open] .diag-when-closed{display:none}
.diag-panel[open] .diag-when-open{display:inline}
.diag-content{border-top:1px solid var(--line);padding:20px 26px 22px}
.diag-toolbar{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:16px}
.diag-search{width:300px;max-width:100%;min-width:0;font-size:12px;background:var(--card-2)}
.diag-caption{color:var(--dim);font-size:12px;line-height:1.6}
.diag-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
.diag-card{min-width:0;border:1px solid var(--line);border-radius:12px;padding:16px 18px;background:var(--card-2)}
.diag-card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.diag-card h3{font:550 13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;margin:0;color:var(--text);overflow-wrap:anywhere}
.diag-count{flex-shrink:0;color:var(--danger);background:color-mix(in srgb,var(--danger) 8%,transparent);border-radius:6px;padding:2px 7px;font-size:12px}
.diag-meta{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;color:var(--muted);font-size:11px}
.diag-meta span{padding:1px 6px;border:1px solid var(--line);border-radius:4px}
.diag-excerpt{font:12px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);margin:12px 0;min-height:40px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow-wrap:anywhere}
.diag-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.diag-actions .btn{font-size:12px;padding:6px 10px;border-radius:7px}
.diag-copy{color:var(--accent-2);background:color-mix(in srgb,var(--accent) 9%,var(--card));border:1px solid color-mix(in srgb,var(--accent) 25%,var(--line))}
.diag-copy:hover{background:color-mix(in srgb,var(--accent) 16%,var(--card))}
.diag-link{font-size:12px;text-decoration:none;color:var(--muted)}
.diag-link:hover{color:var(--accent-2)}
.diag-detail{margin-top:13px;border-top:1px solid var(--line);padding-top:10px}
.diag-detail>summary{list-style:none;cursor:pointer;color:var(--dim);font-size:11px;display:flex;align-items:center;justify-content:space-between;gap:8px}
.diag-detail>summary::after{content:'+';font-size:16px;line-height:1}
.diag-detail[open]>summary::after{content:'−'}
.diag-detail>summary:hover{color:var(--text)}
.diag-detail-body{padding-top:8px}
.diag-evidence{white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.7 ui-monospace,monospace;background:var(--seg);padding:12px;border:1px solid var(--line-2);border-radius:8px;max-height:220px;overflow:auto;margin:10px 0}
.diag-source{padding:10px 0;border-bottom:1px solid var(--line-2)}
.diag-source:last-child{border:0}
.diag-source-label{color:var(--dim);font-size:11px;overflow-wrap:anywhere;margin:7px 0}
.diag-source a{color:var(--accent-2);font-size:11px;text-decoration:none}
.diag-source p{margin:7px 0}
.diag-prompt{margin-top:12px}
.diag-prompt>summary{font-size:12px;color:var(--muted);cursor:pointer}
.diag-pager{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px;font-size:12px;color:var(--dim)}
.diag-pages{display:flex;align-items:center;gap:10px}
.diag-pages .btn{font-size:12px;padding:5px 9px}
.diag-pages button:disabled{opacity:.35;cursor:default}
.diag-empty{grid-column:1/-1;text-align:center;padding:26px;color:var(--muted);font-size:13px}
@media(max-width:720px){.diag-panel>summary{padding:18px 16px;gap:10px;flex-wrap:wrap}.diag-icon{flex-basis:34px;height:34px}.diag-summary-meta{gap:10px}.diag-summary-meta+.diag-toggle{margin-left:auto}.diag-heading small{font-size:11px}.diag-content{padding:16px}.diag-toolbar{align-items:stretch;flex-direction:column;gap:10px}.diag-search{width:100%}.diag-grid{grid-template-columns:1fr}.diag-pager{align-items:flex-start;flex-wrap:wrap}}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div>
      <h1 id="title">本地 AI 用量</h1>
      <div class="sub" id="rangeLabel">全部时间</div>
    </div>
    <div class="actions">
      <div class="seg" id="rangeSeg">
        <button data-r="24h">24 小时</button><button data-r="7d">7 天</button><button data-r="30d">30 天</button><button data-r="90d">90 天</button><button data-r="all" class="on">全部</button>
      </div>
      <button class="btn btn-icon" id="shareBtn" title="生成分享卡片" aria-label="分享卡片">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>
      </button>
      <button class="btn btn-icon" id="themeBtn" title="外观：切换或自定义页面主题" aria-label="外观">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.9 1.8-1.8 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8z"/><circle cx="7.5" cy="11" r="1.2"/><circle cx="10.5" cy="7.3" r="1.2"/><circle cx="15" cy="7.8" r="1.2"/></svg>
      </button>
    </div>
  </header>

  <div class="notice"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/></svg>
    <span>数据均为根据本地日志的大概统计计算，费用按公开价格估算，具体以各平台实际账单与用量为准。</span></div>

  <div class="filters">
    <div class="f-tools"><div class="chips" id="toolChips" role="group" aria-label="按工具筛选"></div></div>
    <div class="f-selects">
      <label class="sel-wrap"><span>项目</span><select class="sel" id="projSel" aria-label="项目筛选"></select></label>
      <label class="sel-wrap"><span>模型</span><select class="sel" id="modelSel" aria-label="模型筛选"></select></label>
      <button class="btn btn-ghost btn-sm" id="resetBtn" hidden>清除筛选</button>
    </div>
  </div>

  <nav class="tabs" id="tabs">
    <button data-tab="overview">概览</button>
    <button data-tab="models">模型与工具</button>
    <button data-tab="calls">MCP 与 Skill</button>
    <button data-tab="cmds">命令执行</button>
    <button data-tab="sessions">项目与会话</button>
    <button data-tab="badges">成就徽章</button>
    <button data-tab="insights">评分与建议</button>
  </nav>

  <!-- 概览 -->
  <div class="tab-panel" data-panel="overview">
    <section class="grid-2">
      <div class="card kpi">
        <svg class="wm" viewBox="0 0 200 200" fill="none" stroke="currentColor" stroke-width="30" stroke-linecap="round"><path d="M62 52a70 70 0 1 0 76 0"/><path d="M100 20v62"/></svg>
        <div class="label">Token</div>
        <div class="big num" id="kTok">–</div>
        <div class="foot num" id="kTokFoot"></div>
      </div>
      <div class="card kpi">
        <svg class="wm" viewBox="0 0 200 200" fill="none" stroke="currentColor" stroke-width="30" stroke-linecap="round"><path d="M44 20l56 76 56-76"/><path d="M100 96v92"/><path d="M52 112h96M52 152h96"/></svg>
        <div class="label">预估费用（人民币）</div>
        <div class="big num" id="kCost">–</div>
        <div class="foot num" id="kCostFoot"></div>
      </div>
    </section>

    <section class="card mini num" id="mini"></section>

    <section class="card">
      <div class="card-head">
        <div><h2>用量天际线</h2><div class="sub" id="heatSub">每日用量</div></div>
        <div class="head-tools">
          <div class="seg" id="spanSeg"><button data-s="auto" class="on" title="从有数据的时间开始，格子自动放大">自适应</button><button data-s="year" title="固定显示最近 53 周">全年</button></div>
          <div class="seg" id="metricSeg"><button data-m="tok" class="on">Token</button><button data-m="cost">预估费用（¥）</button></div>
        </div>
      </div>
      <div class="heat-box" id="heatBox">
        <div class="heat-wrap" id="heatWrap"><svg id="heat"></svg></div>
      </div>
      <div class="heat-foot">
        <span class="hint"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M9 9l11 4-5 2-2 5z"/><path d="M5 3v3M3 5h3M3.5 9.5l1.5-1M9.5 3.5l-1 1.5"/></svg>点击某一天查看当日明细</span>
        <span class="legend-grad" id="heatLegend"></span>
      </div>
      <div class="recent num" id="recent"></div>
      <div id="dayDetail"></div>
      <div class="divider"></div>
      <div class="stats5 num" id="stats5"></div>
    </section>

    <section class="card">
      <div class="card-head sm"><div><h2>用量分布</h2><div class="sub">当前时间范围内的 Token 占比，详细数据见「模型与工具」「项目与会话」</div></div></div>
      <div class="shares">
        <div><div class="l">按工具</div><div class="sbar" id="shTool"></div><div class="slegend" id="lgTool"></div></div>
        <div><div class="l">按模型</div><div class="sbar" id="shModel"></div><div class="slegend" id="lgModel"></div></div>
        <div><div class="l">按项目</div><div class="sbar" id="shProj"></div><div class="slegend" id="lgProj"></div></div>
      </div>
    </section>
  </div>

  <!-- 评分与建议 -->
  <div class="tab-panel" data-panel="insights" hidden>
    <div class="ins-bar" id="insBar"></div>
    <section class="card score-card" id="scoreCard"></section>
    <section class="card roast-card" id="roastList" hidden></section>
    <section class="dims" id="dims"></section>
    <div class="ins-notes" id="insNotes"></div>
    <section class="grid-2 ins-grid">
      <div class="card"><div class="card-head sm"><div><h2>亮点与感谢</h2><div class="sub">你这段时间的投入，值得被看见</div></div></div><div class="ins-list" id="highlights"></div></div>
      <div class="card"><div class="card-head sm"><div><h2>进阶建议</h2><div class="sub">按收益排序，挑感兴趣的试一试，会用得更顺手</div></div></div><div class="ins-list" id="issues"></div></div>
    </section>
    <section class="card" id="fluencyCard"></section>
    <div id="agentExtra"></div>
    <section class="card">
      <details class="rules"><summary>规则估算参考（辅助）</summary>
        <div class="rules-body" id="rulesBody"></div>
      </details>
    </section>
  </div>

  <!-- 成就徽章 -->
  <div class="tab-panel" data-panel="badges" hidden>
    <div class="ins-bar" id="insBar2"></div>
    <section class="grid-2 lv-grid">
      <div class="card lv-card" id="lvCard"></div>
      <div class="card"><div class="card-head sm"><div><h2>本周挑战</h2><div class="sub" id="chSub"></div></div></div><div class="challenges" id="challenges"></div></div>
    </section>
    <section class="card">
      <div class="card-head"><div><h2>成就徽章</h2><div class="sub">每枚徽章分铜、银、金、炫彩四档，按系列分组；随当前时间范围与筛选计算</div></div><div class="badge-sum num" id="badgeSum"></div></div>
      <div class="soon" id="badgeSoon"></div>
      <div class="soon" id="badgeRecent"></div>
      <div id="badgeSeries"></div>
    </section>
  </div>

  <!-- 模型与工具 -->
  <div class="tab-panel" data-panel="models" hidden>
    <section class="card">
      <div class="card-head sm"><div><h2>工具用量</h2><div class="sub">每个 AI 编码工具的 Token、费用和调用情况；点击一行只看这个工具</div></div></div>
      <div class="tbl-wrap"><table class="num" id="toolTbl"></table></div>
    </section>
    <section class="card">
      <div class="card-head">
        <div><h2 id="trendTitle">趋势</h2><div class="sub" id="trendSub"></div></div>
        <div class="seg" id="trendSeg"><button data-t="model" class="on">按模型</button><button data-t="tool">按工具</button><button data-t="type">按类型</button></div>
      </div>
      <div id="trend"></div>
      <div class="tlegend num" id="trendLegend"></div>
    </section>
    <section class="card">
      <div class="card-head sm"><div><h2>模型明细</h2><div class="sub" id="modelSub"></div></div></div>
      <div class="tbl-wrap"><table class="num" id="modelTbl"></table></div>
    </section>
  </div>

  <!-- MCP 与 Skill -->
  <div class="tab-panel" data-panel="calls" hidden>
    <section class="card">
      <div class="card-head">
        <div><h2>MCP 与 Skill</h2><div class="sub" id="callsSub"></div></div>
        <div class="seg" id="callSeg"><button data-k="1" class="on">MCP</button><button data-k="2">Skill</button><button data-k="0">内置工具</button></div>
      </div>
      <div class="stats4 num" id="callStats"></div>
      <div class="grid-2 inner">
        <div><div class="h4"><span id="callRankTitle">按 MCP 服务</span><span class="lg" id="callLegend"></span></div><div class="bars num" id="callRank"></div></div>
        <div><div class="h4"><span>调用趋势</span></div><div id="callTrend" class="num"></div></div>
      </div>
      <div class="tbl-head"><h4>调用明细</h4><span id="callTblSub"></span></div>
      <div class="tbl-wrap"><table class="num" id="callTbl"></table></div>
    </section>
    <section class="card diagnostics-card" id="callDiagnostics" aria-label="报错记录"></section>
  </div>

  <!-- 命令执行 -->
  <div class="tab-panel" data-panel="cmds" hidden>
    <section class="card">
      <div class="card-head">
        <div><h2>命令执行</h2><div class="sub" id="cmdSub"></div></div>
        <div class="head-tools">
          <label class="chk"><input type="checkbox" id="strictChk"> 严格口径（grep / rg 无匹配也算失败）</label>
          <div class="seg" id="cmdSeg"><button data-s="count" class="on">按次数</button><button data-s="fail">按失败率</button></div>
        </div>
      </div>
      <div class="stats4 num" id="cmdStats"></div>
      <div class="by-tool num" id="cmdByTool"></div>
      <div class="grid-2 inner">
        <div><div class="h4"><span>命令排行</span><span class="lg"><span><i class="dot" style="background:#10b981"></i>成功</span><span><i class="dot" style="background:#f43f5e"></i>失败</span></span></div><div class="bars num" id="cmdRank"></div></div>
        <div><div class="h4"><span>成功率趋势</span></div><div id="cmdTrend" class="num"></div>
          <div class="h4" style="margin-top:22px"><span>退出码分布</span></div><div id="cmdCodes" class="num"></div></div>
      </div>
      <div class="tbl-head"><h4>命令明细</h4><span id="cmdTblSub"></span></div>
      <div class="tbl-wrap"><table class="num" id="cmdTbl"></table></div>
    </section>
    <section class="card diagnostics-card" id="cmdDiagnostics" aria-label="报错记录"></section>
  </div>

  <!-- 项目与会话 -->
  <div class="tab-panel" data-panel="sessions" hidden>
    <section class="grid-2">
      <div class="card">
        <div class="card-head sm"><div><h2>项目排行</h2><div class="sub">点击项目即可筛选</div></div></div>
        <div class="bars num" id="projBars"></div>
      </div>
      <div class="card">
        <div class="card-head sm"><div><h2>活跃时段</h2><div class="sub">按星期 × 小时的 Token 分布</div></div></div>
        <div id="hours"></div>
      </div>
    </section>
    <section class="card">
      <div class="card-head sm">
        <div><h2>会话明细</h2><div class="sub" id="sessSub"></div></div>
        <div class="head-tools"><input class="search" id="sessSearch" placeholder="搜索标题 / 项目 / 模型 / 会话 ID"><button class="btn btn-sm" id="exportBtn" title="导出当前筛选下的会话明细">导出 CSV</button></div>
      </div>
      <div class="tbl-wrap"><table class="num" id="sessTbl"></table></div>
      <div class="pager" id="pager"></div>
    </section>
  </div>

  <footer id="foot"></footer>
</div>
<div class="tip" id="tip"></div>

<!-- 外观（页面主题） -->
<div class="modal" id="themeModal" hidden>
  <div class="sheet" role="dialog" aria-label="外观">
    <div class="side-head"><h3>外观</h3><button class="btn btn-icon btn-ghost" id="themeClose" aria-label="关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div class="field">预设与我的主题<div class="swatches" id="pageThemes"></div></div>
    <details class="editor" id="pageEditor">
      <summary>自定义当前主题</summary>
      <div class="ed-grid" id="pageFields"></div>
      <div class="btn-row">
        <button class="btn btn-primary btn-sm" id="pageSave">保存为我的主题</button>
        <button class="btn btn-danger btn-sm" id="pageDelete" hidden>删除</button>
      </div>
    </details>
    <div class="field">分享与导入
      <textarea class="code-in" id="pageImportText" rows="2" placeholder="粘贴主题代码或 JSON 后点「导入」；留空点「导入」可选择文件"></textarea>
      <div class="btn-row">
        <button class="btn btn-sm" id="pageCopy">复制主题代码</button>
        <button class="btn btn-sm" id="pageImport">导入</button>
        <input type="file" id="pageImportFile" accept=".json,application/json" hidden>
      </div>
    </div>
    <div class="share-note">也可以让 Agent 设计主题：对 Claude 说“帮我设计一个 xx 风格的看板主题”，它会把主题写到 <code>~/.token-usage/themes/</code>，重新生成看板后出现在这里。</div>
  </div>
</div>

<!-- 分享卡片 -->
<div class="modal" id="shareModal" hidden>
  <div class="share-box" role="dialog" aria-label="分享卡片">
    <div class="share-preview" id="sharePreview"></div>
    <div class="share-side">
      <div class="side-head"><h3>分享卡片</h3><button class="btn btn-icon btn-ghost" id="shareClose" aria-label="关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <label class="field">名称<input type="text" id="shareName" maxlength="24" placeholder="你的名字或昵称"></label>
      <label class="field">副标题<input type="text" id="shareSub" maxlength="40" placeholder="的 AI 编码用量报告"></label>
      <div class="field">卡片主题<div class="thumbs" id="shareThumbs"></div></div>
      <details class="editor" id="cardEditor">
        <summary>自定义卡片主题</summary>
        <div class="ed-grid" id="cardFields"></div>
        <div class="btn-row">
          <button class="btn btn-primary btn-sm" id="cardSave">保存为新主题</button>
          <button class="btn btn-danger btn-sm" id="cardDelete" hidden>删除</button>
        </div>
      </details>
      <div class="field">展示内容<div class="secs" id="shareSecs"></div><label class="chk"><input type="checkbox" id="shareCost"> 显示费用</label></div>
      <div class="field">分享模板（主题 + 展示内容）
        <textarea class="code-in" id="tplImportText" rows="2" placeholder="粘贴模板代码或 JSON 后点「导入」；留空点「导入」可选择文件"></textarea>
        <div class="btn-row">
          <button class="btn btn-sm" id="tplCopy">复制模板代码</button>
          <button class="btn btn-sm" id="tplImport">导入</button>
          <input type="file" id="tplImportFile" accept=".json,application/json" hidden>
        </div>
      </div>
      <div class="share-note">卡片数据跟随当前的时间范围、工具、项目和模型筛选；数据为大概统计，具体以实际为准。想要新风格，也可以对 Claude 说“帮我设计一个 xx 风格的分享卡片主题”。</div>
      <div class="btns">
        <button class="btn btn-primary" id="shareDownload">下载 PNG</button>
        <button class="btn" id="shareCopy">复制图片</button>
        <button class="btn btn-ghost" id="shareAll" title="所有卡片主题拼成一张长图">导出全部主题</button>
      </div>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>

<script id="usage-data" type="application/json">__TOKEN_USAGE_DATA__</script>
<script>
(function () {
'use strict';
const D = JSON.parse(document.getElementById('usage-data').textContent);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const store = {
  get(k) { try { return localStorage.getItem('tku.' + k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem('tku.' + k, v); } catch (e) { /* 隐私模式等场景忽略 */ } },
};

// ---------- 颜色与分享工具
const _cx = document.createElement('canvas').getContext('2d');
const _cc = new Map();
function rgba(c) {
  const key = String(c);
  if (_cc.has(key)) return _cc.get(key);
  _cx.fillStyle = '#000'; _cx.fillStyle = key; const s = _cx.fillStyle; let v;
  if (s[0] === '#') v = [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16), 1];
  else { const m = s.match(/[\d.]+/g).map(Number); v = [m[0], m[1], m[2], m[3] == null ? 1 : m[3]]; }
  _cc.set(key, v); return v;
}
function mix(a, b, t) { const x = rgba(a), y = rgba(b); return 'rgb(' + [0, 1, 2].map((i) => Math.round(x[i] + (y[i] - x[i]) * t)).join(',') + ')'; }
function alpha(c, a) { const x = rgba(c); return 'rgba(' + x[0] + ',' + x[1] + ',' + x[2] + ',' + Math.round(a * 1000) / 1000 + ')'; }
function toHex(c) { const x = rgba(c); return '#' + x.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join(''); }
/** 热力图取色：t ∈ (0,1]；steps 为 GitHub 式分档，smooth 为多段渐变 */
function heatPick(t, stops, mode) {
  if (!stops || !stops.length) return null;
  if (stops.length === 1) return stops[0];
  if (mode === 'steps') return stops[Math.min(stops.length - 1, Math.max(0, Math.ceil(t * stops.length) - 1))];
  const p = t * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(p));
  return mix(stops[i], stops[i + 1], p - i);
}
function heat4(stops, mode) { return mode === 'steps' && stops.length === 4 ? stops.map(toHex) : [0.25, 0.5, 0.75, 1].map((t) => toHex(heatPick(t, stops, 'smooth'))); }
function b64e(s) { return btoa(unescape(encodeURIComponent(s))); }
function b64d(s) { return decodeURIComponent(escape(atob(s))); }
function parseShared(text) {
  text = String(text || '').trim();
  if (!text) throw new Error('内容为空');
  const m = /^TKU-[A-Z]+:([\s\S]+)$/.exec(text);
  return JSON.parse(m ? b64d(m[1].replace(/\s+/g, '')) : text);
}
function downloadText(name, text) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch (e) {
    const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (e2) { ok = false; } ta.remove(); return ok;
  }
}
function newId(prefix) { return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }
function readFileText(input) { return new Promise((res, rej) => { const f = input.files && input.files[0]; if (!f) return rej(new Error('未选择文件')); const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsText(f); input.value = ''; }); }
function loadList(key) { try { const v = JSON.parse(store.get(key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function saveList(key, list) { store.set(key, JSON.stringify(list)); }
/** 删除类操作统一二次确认：第一次点击变成「再点一次确认」，3 秒内再点才执行 */
function armed(btn) {
  if (btn.dataset.armed) { disarm(btn); return true; }
  btn.dataset.armed = '1'; btn.dataset.label = btn.textContent; btn.textContent = '再点一次确认删除'; btn.classList.add('is-armed');
  clearTimeout(btn._armT); btn._armT = setTimeout(() => disarm(btn), 3000); return false;
}
function disarm(btn) { if (!btn || !btn.dataset.armed) return; clearTimeout(btn._armT); btn.textContent = btn.dataset.label; delete btn.dataset.armed; btn.classList.remove('is-armed'); }
/** 耗时操作统一：执行期间显示处理中并禁用，防止重复点击 */
function withBusy(btn) {
  const f = btn.onclick; if (!f) return;
  btn.onclick = async (e) => { if (btn.classList.contains('is-busy')) return; btn.classList.add('is-busy'); btn.setAttribute('aria-busy', 'true'); try { await f.call(btn, e); } finally { btn.classList.remove('is-busy'); btn.removeAttribute('aria-busy'); } };
}
/** 复制类按钮统一反馈：按钮文字短暂变为「已复制」 */
function flashDone(btn, text) { if (!btn) return; const o = btn.dataset.label || btn.textContent; btn.dataset.label = o; btn.textContent = text || '已复制'; btn.classList.add('is-done'); clearTimeout(btn._doneT); btn._doneT = setTimeout(() => { btn.textContent = o; btn.classList.remove('is-done'); delete btn.dataset.label; }, 1400); }
/** 切换类控件统一读屏状态：.on 同步到 aria-pressed */
function syncPressed(root) { (root || document).querySelectorAll('.seg button, .chip, .swatch, .thumb').forEach((b) => b.setAttribute('aria-pressed', b.classList.contains('on') ? 'true' : 'false')); }
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 2000); }

// 主题文件（Agent 或用户写到 ~/.token-usage/themes/*.json，由脚本内嵌进来）
const FILE_THEMES = Array.isArray(D.themes) ? D.themes : [];
function themeKind(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.kind) return o.kind;
  if (o.theme && (o.sections || o.subtitle)) return 'card-template';
  if (o.vars) return 'page-theme';
  if (o.background || o.colors) return 'card-theme';
  return null;
}

// ---------- 页面主题
const CSS_VAR = { bg: 'bg', card: 'card', card2: 'card-2', line: 'line', line2: 'line-2', text: 'text', muted: 'muted', dim: 'dim', accent: 'accent', accent2: 'accent-2',
  cell: 'cell', cellFuture: 'cell-future', seg: 'seg', segOn: 'seg-on', grid: 'grid', tip: 'tip', wm: 'wm', danger: 'danger' };
const PAGE_PRESETS = [
  { kind: 'page-theme', id: 'dark', name: '默认深色', scheme: 'dark', builtin: true, heatMode: 'smooth', heat: ['#1e3a6e', '#60a5fa'],
    vars: { bg: '#0c0c0d', card: '#131314', card2: '#171718', line: '#242426', line2: '#1c1c1e', text: '#f4f4f5', muted: '#a1a1aa', dim: '#6b6b73', accent: '#3b82f6', accent2: '#60a5fa',
      cell: '#1d1d20', cellFuture: '#161618', seg: '#0f0f10', segOn: '#1a1a1c', grid: '#1f1f22', tip: '#1b1b1d', wm: 'rgba(255,255,255,.045)' } },
  { kind: 'page-theme', id: 'light', name: '默认浅色', scheme: 'light', builtin: true, heatMode: 'smooth', heat: ['#bfdbfe', '#1d4ed8'],
    vars: { bg: '#f6f6f7', card: '#ffffff', card2: '#fbfbfc', line: '#e6e6e9', line2: '#efeff1', text: '#18181b', muted: '#52525b', dim: '#8b8b94', accent: '#2563eb', accent2: '#3b82f6',
      cell: '#ececef', cellFuture: '#f4f4f6', seg: '#f1f1f3', segOn: '#ffffff', grid: '#efeff1', tip: '#ffffff', wm: 'rgba(0,0,0,.04)' } },
  { kind: 'page-theme', id: 'github-dark', name: 'GitHub 深色', scheme: 'dark', builtin: true, heatMode: 'steps', heat: ['#0e4429', '#006d32', '#26a641', '#39d353'],
    vars: { bg: '#0d1117', card: '#151b23', card2: '#1a2029', line: '#30363d', line2: '#21262d', text: '#e6edf3', muted: '#9198a1', dim: '#6e7681', accent: '#2ea043', accent2: '#3fb950',
      cell: '#212830', cellFuture: '#171c23', seg: '#010409', segOn: '#212830', grid: '#21262d', tip: '#151b23', wm: 'rgba(255,255,255,.04)' } },
  { kind: 'page-theme', id: 'github-light', name: 'GitHub 浅色', scheme: 'light', builtin: true, heatMode: 'steps', heat: ['#9be9a8', '#40c463', '#30a14e', '#216e39'],
    vars: { bg: '#f6f8fa', card: '#ffffff', card2: '#f6f8fa', line: '#d1d9e0', line2: '#eaeef2', text: '#1f2328', muted: '#59636e', dim: '#818b98', accent: '#1a7f37', accent2: '#1f883d',
      cell: '#ebedf0', cellFuture: '#f3f5f7', seg: '#eff2f5', segOn: '#ffffff', grid: '#eaeef2', tip: '#ffffff', wm: 'rgba(0,0,0,.035)' } },
];
/** 补全派生色：只给了背景 / 卡片 / 文字 / 强调色也能用 */
function resolvePage(t) {
  const dark = (t.scheme || 'dark') !== 'light';
  const v = Object.assign({}, t.vars || {});
  v.bg = v.bg || (dark ? '#0c0c0d' : '#f6f6f7'); v.card = v.card || (dark ? '#131314' : '#ffffff');
  v.text = v.text || (dark ? '#f4f4f5' : '#18181b'); v.accent = v.accent || '#3b82f6';
  v.line = v.line || mix(v.card, v.text, 0.12); v.muted = v.muted || mix(v.text, v.bg, 0.35);
  v.card2 = v.card2 || mix(v.card, v.text, 0.025); v.line2 = v.line2 || mix(v.card, v.line, 0.6);
  v.dim = v.dim || mix(v.muted, v.bg, 0.3); v.accent2 = v.accent2 || mix(v.accent, dark ? '#ffffff' : '#000000', 0.18);
  v.cell = v.cell || t.empty || mix(v.card, v.text, 0.07); v.cellFuture = v.cellFuture || mix(v.card, v.text, 0.03);
  v.seg = v.seg || mix(v.bg, v.card, 0.5); v.segOn = v.segOn || mix(v.card, v.text, 0.05);
  v.grid = v.grid || v.line2; v.tip = v.tip || v.card; v.wm = v.wm || alpha(v.text, dark ? 0.045 : 0.04); v.danger = v.danger || '#f87171';
  const heat = Array.isArray(t.heat) && t.heat.length ? t.heat : [mix(v.card, v.accent, 0.25), v.accent];
  return { kind: 'page-theme', id: t.id, name: t.name || '未命名', scheme: dark ? 'dark' : 'light', vars: v, heat, heatMode: t.heatMode === 'steps' ? 'steps' : 'smooth',
    radius: Math.max(0, Math.min(32, +t.radius || 18)), builtin: !!t.builtin, source: t.source };
}
let myPageThemes = loadList('pageThemes');
function allPageThemes() {
  const files = FILE_THEMES.filter((t) => themeKind(t) === 'page-theme').map((t) => Object.assign({}, t, { id: t.id || 'file-' + (t.name || 'theme'), source: 'file' }));
  return PAGE_PRESETS.concat(files, myPageThemes);
}
let PAGE = resolvePage(PAGE_PRESETS[0]);
function applyPageTheme(spec, persist) {
  PAGE = resolvePage(spec);
  const root = document.documentElement;
  root.setAttribute('data-theme', PAGE.scheme);
  for (const k of Object.keys(CSS_VAR)) root.style.setProperty('--' + CSS_VAR[k], PAGE.vars[k]);
  root.style.setProperty('--radius', PAGE.radius + 'px');
  if (persist && spec.id) store.set('pageTheme', spec.id);
}
function initialPageTheme() {
  const list = allPageThemes(), saved = store.get('pageTheme');
  const hit = list.find((t) => t.id === saved) || FILE_THEMES.find((t) => themeKind(t) === 'page-theme' && t.default);
  if (hit) return list.find((t) => t.id === hit.id) || hit;
  const legacy = store.get('theme');  // 旧版只存 dark / light
  const light = legacy ? legacy === 'light' : matchMedia('(prefers-color-scheme: light)').matches;
  return PAGE_PRESETS[light ? 1 : 0];
}
applyPageTheme(initialPageTheme(), false);

function renderHeatLegend() {
  const el = $('heatLegend'); if (!el) return;
  el.innerHTML = PAGE.heatMode === 'steps'
    ? '少 ' + [PAGE.vars.cell].concat(PAGE.heat).map((c) => '<b class="lg-step" style="background:' + c + '"></b>').join('') + ' 多'
    : '少 <i style="background:linear-gradient(90deg,' + PAGE.heat.join(',') + ')"></i> 多';
}

// 外观面板
const PAGE_FIELDS = [
  ['name', '名称', 'text'], ['scheme', '明暗', 'select', [['dark', '深色'], ['light', '浅色']]],
  ['bg', '页面背景', 'color'], ['card', '卡片背景', 'color'], ['line', '边框', 'color'], ['text', '文字', 'color'],
  ['muted', '次要文字', 'color'], ['accent', '强调色', 'color'],
  ['heat0', '热力图 1', 'color'], ['heat1', '热力图 2', 'color'], ['heat2', '热力图 3', 'color'], ['heat3', '热力图 4', 'color'],
  ['heatMode', '热力图过渡', 'select', [['smooth', '渐变'], ['steps', '分档（GitHub 风格）']]], ['radius', '圆角', 'range', 0, 28],
];
let pageDraft = null;
function pageToDraft(t) {
  const r = resolvePage(t), h = heat4(r.heat, r.heatMode);
  return { id: r.id, name: r.name, scheme: r.scheme, bg: toHex(r.vars.bg), card: toHex(r.vars.card), line: toHex(r.vars.line), text: toHex(r.vars.text),
    muted: toHex(r.vars.muted), accent: toHex(r.vars.accent), heat0: h[0], heat1: h[1], heat2: h[2], heat3: h[3], heatMode: r.heatMode, radius: r.radius };
}
function draftToPage(d, id) {
  return { kind: 'page-theme', id: id || d.id, name: d.name || '我的主题', scheme: d.scheme, heatMode: d.heatMode, radius: +d.radius,
    heat: [d.heat0, d.heat1, d.heat2, d.heat3], vars: { bg: d.bg, card: d.card, line: d.line, text: d.text, muted: d.muted, accent: d.accent } };
}
function fieldHtml(prefix, f, val) {
  const [k, label, type, a, b] = f, id = prefix + '_' + k;
  let input;
  if (type === 'select') input = '<select id="' + id + '" data-k="' + k + '">' + a.map(([v, t]) => '<option value="' + v + '"' + (String(val) === v ? ' selected' : '') + '>' + t + '</option>').join('') + '</select>';
  else if (type === 'range') input = '<input type="range" id="' + id + '" data-k="' + k + '" min="' + a + '" max="' + b + '" value="' + val + '">';
  else if (type === 'color') input = '<input type="color" id="' + id + '" data-k="' + k + '" value="' + esc(val) + '">';
  else input = '<input type="text" id="' + id + '" data-k="' + k + '" value="' + esc(val) + '" maxlength="24">';
  return '<label class="ed ' + (type === 'color' ? 'ed-color' : 'ed-wide') + '"><span>' + label + '</span>' + input + '</label>';
}
function renderPageThemes() {
  const cur = PAGE.id;
  $('pageThemes').innerHTML = allPageThemes().map((t) => {
    const r = resolvePage(t), v = r.vars, h = heat4(r.heat, r.heatMode);
    return '<button class="swatch' + (t.id === cur ? ' on' : '') + '" data-id="' + esc(t.id) + '"><span class="sw-prev" style="background:' + v.bg + '"><i style="background:' + v.card + ';border-color:' + v.line + '"><b style="background:' + v.accent + '"></b>' +
      h.map((c) => '<em style="background:' + c + '"></em>').join('') + '</i></span><span class="sw-name">' + esc(r.name) + (t.source === 'file' ? ' · 文件' : t.builtin ? '' : ' · 我的') + '</span></button>';
  }).join('');
  $('pageThemes').querySelectorAll('.swatch').forEach((b) => b.onclick = () => {
    const t = allPageThemes().find((x) => x.id === b.dataset.id); if (!t) return;
    applyPageTheme(t, true); pageDraft = pageToDraft(t); renderPageEditor(); renderPageThemes(); render();
  });
}
function renderPageEditor() {
  if (!pageDraft) pageDraft = pageToDraft(allPageThemes().find((t) => t.id === PAGE.id) || PAGE);
  $('pageFields').innerHTML = PAGE_FIELDS.map((f) => fieldHtml('pg', f, pageDraft[f[0]])).join('');
  $('pageFields').querySelectorAll('[data-k]').forEach((el) => el.oninput = () => {
    pageDraft[el.dataset.k] = el.value;
    const spec = draftToPage(pageDraft); applyPageTheme(spec, false); render();
  });
  const mine = myPageThemes.some((t) => t.id === PAGE.id);
  $('pageSave').textContent = mine ? '保存修改' : '保存为我的主题'; $('pageDelete').hidden = !mine; disarm($('pageDelete'));
}
$('themeBtn').onclick = () => { pageDraft = null; renderPageThemes(); renderPageEditor(); $('themeModal').hidden = false; };
$('themeClose').onclick = () => { $('themeModal').hidden = true; applyPageTheme(allPageThemes().find((t) => t.id === store.get('pageTheme')) || allPageThemes().find((t) => t.id === PAGE.id) || PAGE, false); render(); };
$('themeModal').onclick = (e) => { if (e.target.id === 'themeModal') $('themeClose').onclick(); };
function savePageAsNew() {
  const spec = draftToPage(pageDraft, newId('my')); if (!pageDraft.name || PAGE_PRESETS.some((p) => p.name === spec.name)) spec.name = (pageDraft.name || '我的主题') + ' · 自定义';
  myPageThemes.push(spec); saveList('pageThemes', myPageThemes); applyPageTheme(spec, true); pageDraft = pageToDraft(spec);
  renderPageThemes(); renderPageEditor(); toast('已保存为「' + spec.name + '」');
}
$('pageSave').onclick = () => {
  const i = myPageThemes.findIndex((t) => t.id === PAGE.id); if (i < 0) return savePageAsNew();
  myPageThemes[i] = draftToPage(pageDraft, PAGE.id); saveList('pageThemes', myPageThemes); applyPageTheme(myPageThemes[i], true); renderPageThemes(); toast('已保存');
};
$('pageDelete').onclick = () => {
  const i = myPageThemes.findIndex((t) => t.id === PAGE.id); if (i < 0) return;
  if (!armed($('pageDelete'))) return;
  myPageThemes.splice(i, 1); saveList('pageThemes', myPageThemes); applyPageTheme(PAGE_PRESETS[0], true); pageDraft = null;
  renderPageThemes(); renderPageEditor(); render(); toast('已删除');
};
function currentPageSpec() { const t = allPageThemes().find((x) => x.id === PAGE.id); return t && !t.builtin ? Object.assign({}, t, { source: undefined }) : draftToPage(pageToDraft(PAGE), PAGE.id); }
$('pageCopy').onclick = async () => { const ok = await copyText('TKU-PAGE:' + b64e(JSON.stringify(currentPageSpec()))); if (ok) flashDone($('pageCopy')); toast(ok ? '主题代码已复制，发给别人导入即可' : '复制失败，请改用下载 JSON'); };
$('pageImport').onclick = () => { if (!$('pageImportText').value.trim()) return $('pageImportFile').click(); try { toast(importAny(parseShared($('pageImportText').value))); $('pageImportText').value = ''; } catch (e) { toast('导入失败：' + e.message); } };
$('pageImportFile').onchange = async (e) => { try { toast(importAny(parseShared(await readFileText(e.target)))); } catch (err) { toast('导入失败：' + err.message); } e.target.value = ''; };

// ---------- 常量与格式化
const TOOL_COLORS = { claude: '#e07a52', codex: '#3b82f6', opencode: '#f59e0b', zcode: '#8b5cf6', pi: '#ec4899', omp: '#14b8a6',
  qoder: '#22c55e', workbuddy: '#06b6d4', kimi: '#6366f1', openclaw: '#d946ef', hermes: '#a3e635' };
const PALETTE = ['#3b82f6', '#0ea5e9', '#8b5cf6', '#10b981', '#f59e0b', '#f43f5e', '#14b8a6', '#a3e635', '#ec4899', '#6366f1'];
const OTHER = '#52525b';
const TYPE_SERIES = [['inp', '输入', '#3b82f6'], ['out', '输出', '#10b981'], ['cr', '缓存读', '#8b5cf6'], ['cw', '缓存写', '#f59e0b']];
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DAY = 864e5;

function trim1(x) { return x.toFixed(1).replace(/\.0$/, ''); }
function fmt(n) {
  n = +n || 0; const a = Math.abs(n);
  if (a >= 1e8) return trim1(n / 1e8) + '亿';
  if (a >= 1e4) return trim1(n / 1e4) + '万';
  if (a > 0 && a < 10 && n % 1) return n.toFixed(1);
  return Math.round(n).toLocaleString('zh-CN');
}
const CUR = D.currency || { symbol: '¥', code: 'CNY', usd_cny: 1 };
function usd(n) {
  n = +n || 0; const c = CUR.symbol;
  if (n >= 1e6) return c + fmt(n);
  if (n >= 100) return c + n.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
  return c + n.toFixed(2);
}
function pct(a, b) { return b ? a / b * 100 : 0; }
function pctStr(p) { return p >= 10 || p === 0 ? Math.round(p) + '%' : p.toFixed(1) + '%'; }
function dkey(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function sod(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function addDays(t, n) { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); }
function cnDate(t) { const d = new Date(t); return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日' + WEEK[d.getDay()]; }
function mdStr(t) { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate(); }
function timeStr(t) { const d = new Date(t); return dkey(d) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
function base(p) { if (!p) return '(未知项目)'; const s = p.replace(/[\\/]+$/, '').split(/[\\/]/); return s[s.length - 1] || p; }
function projLabel(p) { if (!p) return '(未知项目)'; const s = p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean); return s.slice(-2).join('/') || p; }

// ---------- 数据展开
const TOOLS = D.tools.map((t) => t.id);
const TOOL_LABEL = Object.fromEntries(D.tools.map((t) => [t.id, t.label]));
const S = D.sessions.map((s, i) => ({ i, tool: TOOLS[s[0]], id: s[1], proj: s[2], title: s[3], start: s[4], end: s[5] }));
const R = D.rows.map((r) => {
  const s = S[r[0]]; const [y, m, d] = D.days[r[2]].split('-').map(Number);
  return { s: r[0], tool: s.tool, proj: s.proj, model: r[1], day: D.days[r[2]], h: r[3],
    ts: new Date(y, m - 1, d, r[3]).getTime(), calls: r[4], inp: r[5], out: r[6], cr: r[7], cw: r[8],
    reas: r[9], cost: r[10], tok: r[5] + r[6] + r[7] + r[8] };
});
const NOW = Date.now();
const TODAY = sod(NOW);

// 模型 / 项目颜色按全量排名稳定分配
function rankBy(key) { const m = new Map(); for (const r of R) m.set(r[key], (m.get(r[key]) || 0) + r.tok); return [...m.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]); }
const MODEL_RANK = rankBy('model'); const PROJ_RANK = rankBy('proj');
const modelColor = new Map(MODEL_RANK.map((m, i) => [m, PALETTE[i % PALETTE.length]]));
const projColor = new Map(PROJ_RANK.map((p, i) => [p, PALETTE[(i + 2) % PALETTE.length]]));

// ---------- 状态
const presentTools = TOOLS.filter((t) => R.some((r) => r.tool === t));
const state = {
  range: store.get('range') || 'all', tools: new Set(presentTools), proj: -1, model: -1,
  tab: 'overview', heatSpan: store.get('heatSpan') === 'year' ? 'year' : 'auto', metric: 'tok', trend: 'model', day: null, callKind: 1, callFocus: null, cmdSort: 'count', cmdFocus: null, strict: false, sort: 'tok', dir: -1, q: '', page: 0,
};

function rangeStart(r) {
  if (r === '24h') return NOW - DAY;
  if (r === '7d') return addDays(TODAY, -6);
  if (r === '30d') return addDays(TODAY, -29);
  if (r === '90d') return addDays(TODAY, -89);
  return -Infinity;
}
const RANGE_LABEL = { '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天', '90d': '最近 90 天', all: '全部时间' };

function baseRows() { return R.filter((r) => state.tools.has(r.tool) && (state.proj < 0 || r.proj === state.proj) && (state.model < 0 || r.model === state.model)); }
function sum(rows, f) { let t = 0; for (const r of rows) t += r[f]; return t; }
function groupBy(rows, key, f) { const m = new Map(); for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + r[f]); return m; }
function mval(r) { return state.metric === 'cost' ? r.cost : r.tok; }
function mfmt(v) { return state.metric === 'cost' ? usd(v) : fmt(v); }

// ---------- tooltip
const tip = $('tip');
function showTip(html, e) {
  tip.innerHTML = html; tip.style.opacity = 1;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + w > innerWidth - 8) x = e.clientX - w - 14;
  if (y + h > innerHeight - 8) y = e.clientY - h - 14;
  tip.style.left = Math.max(8, x) + 'px'; tip.style.top = Math.max(8, y) + 'px';
}
function hideTip() { tip.style.opacity = 0; }
function tipRow(label, val, color) { return '<div class="r"><span>' + (color ? '<i class="dot" style="background:' + color + '"></i>' : '') + esc(label) + '</span><span>' + val + '</span></div>'; }

// ---------- 筛选控件
function renderFilters() {
  const inRangeAllTools = R.filter((r) => r.ts >= rangeStart(state.range) && (state.proj < 0 || r.proj === state.proj) && (state.model < 0 || r.model === state.model));
  const byTool = groupBy(inRangeAllTools, 'tool', 'tok'), byToolCalls = groupBy(inRangeAllTools, 'tool', 'calls');
  $('toolChips').innerHTML = presentTools.map((t) =>
    '<button class="chip' + (state.tools.has(t) ? ' on' : '') + '" data-t="' + t + '" style="--c:' + TOOL_COLORS[t] + '"><i class="dot" style="background:' + TOOL_COLORS[t] + '"></i>' +
    esc(TOOL_LABEL[t]) + '<span class="v num"' + (byTool.get(t) ? '' : ' title="本地日志不记录 Token，这里显示模型调用次数"') + '>' + (byTool.get(t) ? fmt(byTool.get(t)) : fmt(byToolCalls.get(t) || 0) + ' 次') + '</span></button>').join('');
  $('toolChips').querySelectorAll('.chip').forEach((b) => b.onclick = (e) => {
    const t = b.dataset.t;
    if (e.altKey || e.metaKey) { state.tools = new Set([t]); }
    else if (state.tools.has(t)) { if (state.tools.size > 1) state.tools.delete(t); }
    else state.tools.add(t);
    state.page = 0; render();
  });
  $('projSel').innerHTML = '<option value="-1">全部项目</option>' + PROJ_RANK.map((p) => '<option value="' + p + '"' + (p === state.proj ? ' selected' : '') + ' title="' + esc(D.projects[p]) + '">' + esc(projLabel(D.projects[p])) + '</option>').join('');
  $('modelSel').innerHTML = '<option value="-1">全部模型</option>' + MODEL_RANK.map((m) => '<option value="' + m + '"' + (m === state.model ? ' selected' : '') + '>' + esc(D.models[m]) + '</option>').join('');
  $('resetBtn').hidden = state.proj < 0 && state.model < 0 && state.tools.size === presentTools.length;
  document.querySelectorAll('#rangeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.r === state.range));
  $('rangeLabel').textContent = RANGE_LABEL[state.range] + (D.user ? ' · ' + D.user + (D.host ? '@' + D.host : '') : '');
}
$('projSel').onchange = (e) => { state.proj = +e.target.value; state.page = 0; render(); };
$('modelSel').onchange = (e) => { state.model = +e.target.value; state.page = 0; render(); };
$('resetBtn').onclick = () => { state.proj = -1; state.model = -1; state.tools = new Set(presentTools); render(); };
document.querySelectorAll('#rangeSeg button').forEach((b) => b.onclick = () => { state.range = b.dataset.r; store.set('range', state.range); state.page = 0; render(); });
document.querySelectorAll('#spanSeg button').forEach((b) => {
  b.classList.toggle('on', b.dataset.s === state.heatSpan);
  b.onclick = () => { state.heatSpan = b.dataset.s; store.set('heatSpan', state.heatSpan); document.querySelectorAll('#spanSeg button').forEach((x) => x.classList.toggle('on', x === b)); render(); };
});
document.querySelectorAll('#metricSeg button').forEach((b) => b.onclick = () => {
  state.metric = b.dataset.m; document.querySelectorAll('#metricSeg button').forEach((x) => x.classList.toggle('on', x === b)); render();
});
document.querySelectorAll('#trendSeg button').forEach((b) => b.onclick = () => {
  state.trend = b.dataset.t; document.querySelectorAll('#trendSeg button').forEach((x) => x.classList.toggle('on', x === b)); render();
});

// ---------- KPI
function renderKpi(rows) {
  const tok = sum(rows, 'tok'), cost = sum(rows, 'cost'), inp = sum(rows, 'inp'), out = sum(rows, 'out'), cr = sum(rows, 'cr'), cw = sum(rows, 'cw');
  const calls = sum(rows, 'calls'), sess = new Set(rows.map((r) => r.s)).size;
  $('kTok').textContent = fmt(tok);
  $('kTokFoot').innerHTML = '<span>输入 <b>' + fmt(inp) + '</b></span><span>输出 <b>' + fmt(out) + '</b></span><span>缓存 <b>' + fmt(cr + cw) + '</b></span>';
  $('kCost').textContent = usd(cost);
  const perCall = calls ? cost / calls : 0;
  $('kCostFoot').innerHTML = '<span>每次调用 <b>' + usd(perCall) + '</b></span><span>每百万 Token <b>' + usd(tok ? cost / tok * 1e6 : 0) + '</b></span>' + (D.unpriced.length ? '<span title="' + esc(D.unpriced.join(', ')) + '">未定价模型 <b>' + D.unpriced.length + '</b></span>' : '');
  const hit = pct(cr, cr + inp + cw);
  const items = [
    ['调用次数', fmt(calls), ''], ['会话数', fmt(sess), ''], ['输出 Token', fmt(out), rows.length ? '推理 ' + fmt(sum(rows, 'reas')) : ''],
    ['缓存读', fmt(cr), ''], ['缓存写', fmt(cw), ''], ['缓存命中率', pctStr(hit), '缓存读 / 全部输入'],
  ];
  $('mini').innerHTML = items.map((i) => '<div><div class="l">' + i[0] + '</div><div class="v">' + i[1] + '</div>' + (i[2] ? '<div class="s">' + i[2] + '</div>' : '') + '</div>').join('');
}

// ---------- 天际线热力图
/** 生成取色函数：分档模式按分位数分级（同 GitHub 贡献图），渐变模式按对数刻度 */
function makeHeat(values, stops, mode, minT) {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b), max = nz.length ? nz[nz.length - 1] : 0;
  if (mode === 'steps') {
    const q = stops.slice(1).map((_, i) => nz[Math.floor((i + 1) / stops.length * (nz.length - 1))] || 0);
    return (v) => (v > 0 ? stops[q.reduce((a, t) => a + (v > t ? 1 : 0), 0)] : null);
  }
  return (v) => (v > 0 && max ? heatPick(Math.max(minT || 0.08, Math.log1p(v) / Math.log1p(max)), stops, mode) : null);
}
/** 天际线显示的周数：自适应时从有数据前两周开始，至少 12 周 */
function heatWeeks(firstTs) {
  if (state.heatSpan === 'year' || !isFinite(firstTs)) return state.heatSpan === 'year' ? 53 : 12;
  const lastSat = addDays(TODAY, 6 - new Date(TODAY).getDay());
  return Math.max(12, Math.min(53, Math.ceil((lastSat - sod(firstTs) + DAY) / (7 * DAY)) + 2));
}
function renderHeat(rows) {
  const byDay = new Map(), callsDay = new Map();
  let first = Infinity;
  for (const r of rows) { byDay.set(r.day, (byDay.get(r.day) || 0) + mval(r)); callsDay.set(r.day, (callsDay.get(r.day) || 0) + r.calls); if (r.ts < first) first = r.ts; }
  // 通栏铺满：自适应模式下周数至少铺满宽度（格子最大 32px），全年模式固定 53 周
  const avail = Math.max(300, $('heatBox').clientWidth || 900), L = 44;
  const weeks = state.heatSpan === 'year' ? 53 : Math.min(53, Math.max(heatWeeks(first), Math.floor((avail - L) / 32)));
  const T = 26, P = Math.max(16, Math.min(32, Math.floor((avail - L) / weeks))), C = Math.round(P * 0.76), RX = Math.max(3, Math.round(C / 4.2));
  const lastSat = addDays(TODAY, 6 - new Date(TODAY).getDay());
  const start = addDays(lastSat, -weeks * 7 + 1);
  const rs = rangeStart(state.range);
  const hc = makeHeat([...byDay.values()], PAGE.heat, PAGE.heatMode);
  let cells = '', months = '', lastMonthW = -9;
  const gapW = P >= 24 ? 2 : 3;
  for (let w = 0; w < weeks; w++) {
    for (let d = 0; d < 7; d++) {
      const t = addDays(start, w * 7 + d); const k = dkey(new Date(t));
      if (d === 0) {
        const dt = new Date(t);
        if ((dt.getDate() <= 7 || w === 0) && w - lastMonthW >= gapW) { months += '<text x="' + (L + w * P) + '" y="14">' + (dt.getMonth() + 1) + '月</text>'; lastMonthW = w; }
      }
      const x = L + w * P, y = T + d * P;
      if (t > TODAY) { cells += '<rect x="' + x + '" y="' + y + '" width="' + C + '" height="' + C + '" rx="' + RX + '" fill="var(--cell-future)"/>'; continue; }
      const v = byDay.get(k) || 0; const col = hc(v);
      const out = t < rs && state.range !== 'all';
      const sel = state.day === k, today = t === TODAY;
      cells += '<rect class="c" data-k="' + k + '" data-t="' + t + '" x="' + x + '" y="' + y + '" width="' + C + '" height="' + C + '" rx="' + RX + '" fill="' + (col || 'var(--cell)') + '"' +
        (out ? ' opacity=".45"' : '') + (sel ? ' stroke="var(--accent-2)" stroke-width="2"' : today ? ' stroke="var(--muted)" stroke-width="1.4"' : '') + '/>';
    }
  }
  const wl = [[1, '周一'], [3, '周三'], [5, '周五']].map(([d, s]) => '<text x="0" y="' + (T + d * P + C / 2 + 4) + '">' + s + '</text>').join('');
  const W = L + weeks * P, H = T + 7 * P;
  const svg = $('heat');
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.style.width = W + 'px'; svg.style.height = H + 'px';
  svg.innerHTML = '<g class="axis" style="font-size:13px">' + months + wl + '</g>' + cells;
  $('heatSub').textContent = (state.heatSpan === 'year' ? '最近 53 周' : '最近 ' + weeks + ' 周') + '的每日用量';
  svg.onmousemove = (e) => {
    const k = e.target.dataset && e.target.dataset.k; if (!k) return hideTip();
    const v = byDay.get(k) || 0;
    showTip('<div class="h">' + cnDate(+e.target.dataset.t) + '</div>' + tipRow(state.metric === 'cost' ? '预估费用' : 'Token', mfmt(v)) + tipRow('调用', fmt(callsDay.get(k) || 0)), e);
  };
  svg.onmouseleave = hideTip;
  svg.onclick = (e) => { const k = e.target.dataset && e.target.dataset.k; if (!k) return; state.day = state.day === k ? null : k; render(); };
  renderHeatLegend();
  renderRecent(byDay);
}
/** 天际线右侧的近期概况 */
function currentStreak(active) {
  let t = active.has(dkey(new Date(TODAY))) ? TODAY : addDays(TODAY, -1), n = 0;  // 今天还没用也不算断
  for (; active.has(dkey(new Date(t))); t = addDays(t, -1)) n++;
  return n;
}
function renderRecent(byDay) {
  const val = (t) => byDay.get(dkey(new Date(t))) || 0;
  const sumDays = (from, n) => { let s0 = 0; for (let i = 0; i < n; i++) s0 += val(addDays(from, i)); return s0; };
  const wd = (new Date(TODAY).getDay() + 6) % 7, monthStart = new Date(TODAY); monthStart.setDate(1);
  const last7 = sumDays(addDays(TODAY, -6), 7), prev7 = sumDays(addDays(TODAY, -13), 7);
  const chg = prev7 ? (last7 - prev7) / prev7 * 100 : null;
  const active = new Set([...byDay.entries()].filter((e) => e[1] > 0).map((e) => e[0]));
  const rows = [
    ['今天', mfmt(val(TODAY)), ''],
    ['本周', mfmt(sumDays(addDays(TODAY, -wd), wd + 1)), '周一起'],
    ['本月', mfmt(sumDays(monthStart.getTime(), Math.round((TODAY - monthStart.getTime()) / DAY) + 1)), (new Date(TODAY).getMonth() + 1) + ' 月'],
    ['近 7 天日均', mfmt(last7 / 7), chg === null ? '前 7 天无数据' : '<span class="' + (chg >= 0 ? 'up' : 'down') + '">' + (chg >= 0 ? '↑ ' : '↓ ') + pctStr(Math.abs(chg)) + '</span> 较前 7 天'],
    ['当前连续', currentStreak(active) + ' 天', '共活跃 ' + active.size + ' 天'],
  ];
  $('recent').innerHTML = rows.map(([l, v, sub]) => '<div class="rc-row"><div class="l">' + l + '</div><div class="v">' + v + '</div>' + (sub ? '<small>' + sub + '</small>' : '<small>&nbsp;</small>') + '</div>').join('');
}
function miniBars(entries, total, color, label) {
  if (!entries.length) return '<div class="empty" style="padding:8px 0">无</div>';
  return '<div class="bars">' + entries.map(([k, v]) =>
    '<div class="bar-row" style="cursor:default"><span class="n">' + esc(label(k)) + '</span><span class="v">' + mfmt(v) + '</span><span class="track"><i style="width:' + pct(v, entries[0][1]).toFixed(1) + '%;background:' + color(k) + '"></i></span></div>').join('') + '</div>';
}
function renderDay(rows) {
  const box = $('dayDetail');
  if (!state.day) { box.innerHTML = ''; return; }
  const dr = rows.filter((r) => r.day === state.day);
  const [y, m, d] = state.day.split('-').map(Number); const t = new Date(y, m - 1, d).getTime();
  const tot = dr.reduce((a, r) => a + mval(r), 0);
  const top = (key) => { const g = new Map(); for (const r of dr) g.set(r[key], (g.get(r[key]) || 0) + mval(r)); return [...g.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5); };
  const sess = top('s');
  box.innerHTML = '<div class="day"><div class="day-head"><h3>' + cnDate(t) + ' · ' + mfmt(tot) + '<span style="color:var(--dim);font-size:13px;margin-left:10px">' + fmt(sum(dr, 'calls')) + ' 次调用 · ' + usd(sum(dr, 'cost')) + '</span></h3><button class="btn btn-icon btn-ghost btn-sm" id="dayClose" aria-label="关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
    (dr.length ? '<div class="day-grid num"><div><h4>按工具</h4>' + miniBars(top('tool'), tot, (k) => TOOL_COLORS[k], (k) => TOOL_LABEL[k]) + '</div>' +
      '<div><h4>按模型</h4>' + miniBars(top('model'), tot, (k) => modelColor.get(k), (k) => D.models[k]) + '</div>' +
      '<div><h4>按会话</h4>' + miniBars(sess, tot, (k) => TOOL_COLORS[S[k].tool], (k) => S[k].title || base(D.projects[S[k].proj]) + ' · ' + S[k].id.slice(0, 8)) + '</div></div>'
      : '<div class="empty">当天没有用量</div>') + '</div>';
  $('dayClose').onclick = () => { state.day = null; render(); };
}

// ---------- 占比条
function shareBar(barId, lgId, entries, color, label) {
  const total = entries.reduce((a, e) => a + e[1], 0);
  const top = entries.slice(0, 5); const rest = entries.slice(5).reduce((a, e) => a + e[1], 0);
  const items = top.map(([k, v]) => ({ name: label(k), v, c: color(k) }));
  if (rest > 0) items.push({ name: '其他', v: rest, c: OTHER });
  const vis = items.filter((i) => i.v > 0);
  $(barId).innerHTML = vis.length ? vis.map((i) => '<i style="flex:' + i.v + ' 1 0;background:' + i.c + '" title="' + esc(i.name) + ' ' + pctStr(pct(i.v, total)) + '"></i>').join('') : '<i style="flex:1;background:var(--cell)"></i>';
  $(lgId).innerHTML = vis.map((i) => '<span title="' + esc(i.name) + ' · ' + mfmt(i.v) + '"><i class="dot" style="background:' + i.c + '"></i><em>' + esc(i.name) + '</em><b>' + pctStr(pct(i.v, total)) + '</b></span>').join('');
}
function renderShares(rows) {
  const g = (key) => { const m = new Map(); for (const r of rows) m.set(r[key], (m.get(r[key]) || 0) + mval(r)); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
  shareBar('shModel', 'lgModel', g('model'), (k) => modelColor.get(k), (k) => D.models[k]);
  shareBar('shTool', 'lgTool', g('tool'), (k) => TOOL_COLORS[k], (k) => TOOL_LABEL[k]);
  shareBar('shProj', 'lgProj', g('proj'), (k) => projColor.get(k), (k) => base(D.projects[k]));
}

// ---------- 统计行
function renderStats(rows) {
  const byDay = new Map(); for (const r of rows) byDay.set(r.day, (byDay.get(r.day) || 0) + mval(r));
  const total = [...byDay.values()].reduce((a, b) => a + b, 0);
  const active = [...byDay.entries()].filter((e) => e[1] > 0).map((e) => e[0]).sort();
  let span;
  if (state.range === '24h') span = 1;
  else if (state.range === 'all') span = active.length ? Math.round((TODAY - new Date(active[0].replace(/-/g, '/')).getTime()) / DAY) + 1 : 1;
  else span = { '7d': 7, '30d': 30, '90d': 90 }[state.range];
  let peak = null; byDay.forEach((v, k) => { if (!peak || v > peak[1]) peak = [k, v]; });
  let best = 0, cur = 0, prev = null;
  for (const k of active) {
    const t = new Date(k.replace(/-/g, '/')).getTime();
    cur = prev !== null && Math.round((t - prev) / DAY) === 1 ? cur + 1 : 1; prev = t; if (cur > best) best = cur;
  }
  const streak = currentStreak(new Set(active));
  const items = [
    ['总计', mfmt(total), ''], ['日均用量', mfmt(total / span), '按 ' + span + ' 天平均'],
    ['峰值日期', peak ? mfmt(peak[1]) : '–', peak ? cnDate(new Date(peak[0].replace(/-/g, '/')).getTime()) : ''],
    ['活跃天数', String(active.length), '共 ' + span + ' 天'], ['最长连续', best + ' 天', '当前连续 ' + streak + ' 天'],
  ];
  $('stats5').innerHTML = items.map((i) => '<div><div class="l">' + i[0] + '</div><div class="v">' + i[1] + '</div>' + (i[2] ? '<div class="s">' + i[2] + '</div>' : '') + '</div>').join('');
}

// ---------- 趋势面积图
function monoPath(pts, move) {
  const n = pts.length; if (!n) return '';
  const X = pts.map((p) => p[0]), Y = pts.map((p) => p[1]);
  let d = (move ? 'M' : 'L') + X[0].toFixed(1) + ',' + Y[0].toFixed(1);
  if (n === 1) return d;
  const dx = [], m = [], t = new Array(n);
  for (let i = 0; i < n - 1; i++) { dx[i] = X[i + 1] - X[i]; m[i] = (Y[i + 1] - Y[i]) / (dx[i] || 1); }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += 'C' + (X[i] + h).toFixed(1) + ',' + (Y[i] + t[i] * h).toFixed(1) + ' ' + (X[i + 1] - h).toFixed(1) + ',' + (Y[i + 1] - t[i + 1] * h).toFixed(1) + ' ' + X[i + 1].toFixed(1) + ',' + Y[i + 1].toFixed(1);
  }
  return d;
}
function niceMax(v) { if (v <= 0) return 1; const e = Math.pow(10, Math.floor(Math.log10(v))); const f = v / e; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 4 ? 4 : f <= 5 ? 5 : 8) * e * (f > 8 ? 1.25 : 1); }
function renderTrend(rows) {
  const el = $('trend'); const W = Math.max(300, el.clientWidth), H = el.clientHeight;
  // 分桶
  let buckets = [], unit = 'day';
  const rs = rangeStart(state.range);
  if (state.range === '24h') { unit = 'hour'; const h0 = new Date(NOW); h0.setMinutes(0, 0, 0); for (let i = 23; i >= 0; i--) buckets.push(h0.getTime() - i * 36e5); }
  else {
    let first = isFinite(rs) ? rs : (rows.length ? sod(Math.min(...rows.map((r) => r.ts))) : addDays(TODAY, -29));
    const days = Math.round((TODAY - first) / DAY) + 1;
    if (days > 200) { unit = 'week'; const d0 = new Date(first); first = addDays(first, -((d0.getDay() + 6) % 7)); for (let t = first; t <= TODAY; t = addDays(t, 7)) buckets.push(t); }
    else for (let t = first; t <= TODAY; t = addDays(t, 1)) buckets.push(t);
  }
  const bIndex = (ts) => {
    if (unit === 'hour') { const i = Math.floor((ts - buckets[0]) / 36e5); return i >= 0 && i < buckets.length ? i : -1; }
    if (unit === 'day') { const i = Math.round((sod(ts) - buckets[0]) / DAY); return i >= 0 && i < buckets.length ? i : -1; }
    const i = Math.floor((sod(ts) - buckets[0]) / (7 * DAY) + 1e-6); return i >= 0 && i < buckets.length ? i : -1;
  };
  // 系列
  let series;
  const val = (r) => mval(r);
  if (state.trend === 'type') {
    series = TYPE_SERIES.map(([f, name, c]) => ({ name, c, f: (r) => state.metric === 'cost' ? (r.tok ? r.cost * r[f] / r.tok : 0) : r[f], data: new Array(buckets.length).fill(0) }));
    for (const r of rows) { const i = bIndex(r.ts); if (i < 0) continue; for (const s of series) s.data[i] += s.f(r); }
  } else {
    const key = state.trend === 'model' ? 'model' : 'tool';
    const tot = new Map(); for (const r of rows) tot.set(r[key], (tot.get(r[key]) || 0) + val(r));
    const keys = [...tot.entries()].sort((a, b) => b[1] - a[1]).map((e) => e[0]);
    const topK = keys.slice(0, 6); const idx = new Map(topK.map((k, i) => [k, i]));
    series = topK.map((k) => ({ name: key === 'model' ? D.models[k] : TOOL_LABEL[k], c: key === 'model' ? modelColor.get(k) : TOOL_COLORS[k], data: new Array(buckets.length).fill(0) }));
    if (keys.length > 6) series.push({ name: '其他', c: OTHER, data: new Array(buckets.length).fill(0) });
    for (const r of rows) { const i = bIndex(r.ts); if (i < 0) continue; const j = idx.has(r[key]) ? idx.get(r[key]) : series.length - 1; series[j].data[i] += val(r); }
  }
  series = series.filter((s) => s.data.some((v) => v > 0));
  const unitLabel = { hour: '每小时', day: '每日', week: '每周' }[unit];
  $('trendTitle').textContent = { model: '按模型', tool: '按工具', type: '按类型' }[state.trend];
  $('trendSub').textContent = unitLabel + (state.metric === 'cost' ? '预估费用' : ' Token') + '，堆叠显示';
  if (!series.length) { el.innerHTML = '<div class="empty">当前筛选下没有数据</div>'; $('trendLegend').innerHTML = ''; return; }
  const cum = []; let acc = new Array(buckets.length).fill(0);
  for (const s of series) { acc = acc.map((a, i) => a + s.data[i]); cum.push(acc.slice()); }
  const ymax = niceMax(Math.max(...acc) * 1.05);
  const pl = 56, pr = 18, pt = 12, pb = 30, iw = W - pl - pr, ih = H - pt - pb;
  const X = (i) => pl + (buckets.length === 1 ? iw / 2 : i * iw / (buckets.length - 1));
  const Y = (v) => pt + ih - v / ymax * ih;
  let g = '<g class="axis">';
  for (let k = 0; k <= 4; k++) { const v = ymax * k / 4, y = Y(v); g += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + y + '" y2="' + y + '" stroke="var(--grid)"/><text x="' + (pl - 10) + '" y="' + (y + 4) + '" text-anchor="end">' + mfmt(v) + '</text>'; }
  const nl = Math.min(buckets.length, Math.max(2, Math.floor(iw / 90)));
  for (let k = 0; k < nl; k++) {
    const i = Math.round(k * (buckets.length - 1) / Math.max(1, nl - 1));
    const lab = unit === 'hour' ? new Date(buckets[i]).getHours() + ':00' : mdStr(buckets[i]);
    g += '<text x="' + X(i) + '" y="' + (H - 8) + '" text-anchor="' + (k === 0 ? 'start' : k === nl - 1 ? 'end' : 'middle') + '">' + lab + '</text>';
  }
  g += '</g>';
  let areas = '', defs = '';
  for (let j = series.length - 1; j >= 0; j--) {
    const top = cum[j].map((v, i) => [X(i), Y(v)]);
    const bot = (j ? cum[j - 1] : new Array(buckets.length).fill(0)).map((v, i) => [X(i), Y(v)]).reverse();
    defs += '<linearGradient id="gr' + j + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + series[j].c + '" stop-opacity=".32"/><stop offset="1" stop-color="' + series[j].c + '" stop-opacity=".06"/></linearGradient>';
    areas += '<path d="' + monoPath(top, true) + monoPath(bot, false) + 'Z" fill="url(#gr' + j + ')"/>';
    areas += '<path d="' + monoPath(top, true) + '" fill="none" stroke="' + series[j].c + '" stroke-width="1.8"/>';
  }
  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none"><defs>' + defs + '</defs>' + g + areas +
    '<line id="hoverLine" y1="' + pt + '" y2="' + (pt + ih) + '" stroke="var(--muted)" stroke-dasharray="3 3" opacity="0"/><rect x="' + pl + '" y="' + pt + '" width="' + iw + '" height="' + ih + '" fill="transparent" id="hoverRect"/></svg>';
  const hl = $('hoverLine');
  $('hoverRect').onmousemove = (e) => {
    const box = el.getBoundingClientRect(); const x = (e.clientX - box.left) * W / box.width;
    const i = Math.max(0, Math.min(buckets.length - 1, Math.round((x - pl) / (iw / Math.max(1, buckets.length - 1)))));
    hl.setAttribute('x1', X(i)); hl.setAttribute('x2', X(i)); hl.setAttribute('opacity', 1);
    const head = unit === 'hour' ? timeStr(buckets[i]) : unit === 'week' ? mdStr(buckets[i]) + ' 起一周' : cnDate(buckets[i]);
    showTip('<div class="h">' + head + ' · ' + mfmt(acc[i]) + '</div>' + series.map((s) => tipRow(s.name, mfmt(s.data[i]), s.c)).join(''), e);
  };
  $('hoverRect').onmouseleave = () => { hl.setAttribute('opacity', 0); hideTip(); };
  $('trendLegend').innerHTML = series.map((s) => '<span><i style="background:' + s.c + '"></i>' + esc(s.name) + ' <b>' + mfmt(s.data.reduce((a, b) => a + b, 0)) + '</b></span>').join('');
}

// ---------- MCP 与 Skill
const CN = D.callNames || [];
const C = (D.calls || []).map((r) => {
  const s = S[r[0]]; const [y, m, d] = D.days[r[3]].split('-').map(Number);
  return { s: r[0], tool: s.tool, proj: s.proj, kind: r[1], name: r[2], day: D.days[r[3]], h: r[4],
    ts: new Date(y, m - 1, d, r[4]).getTime(), via: r[5], n: r[6], err: r[7], known: r[8] ?? (s.tool === 'codex' ? r[7] : r[6]) };
});
const VIA = ['明确调用', '用户命令', '读取记录', '包装层推断'];
const VIA_COLORS = ['#3b82f6', '#f59e0b', '#8b5cf6', '#64748b'];
const KIND_LABEL = ['内置工具', 'MCP', 'Skill'];
function mcpServer(n) { return CN[n].split('::')[0]; }
function mcpTool(n) { const p = CN[n].split('::'); return p[1] || '(未知工具)'; }
function callGroupKey(c) { return c.kind === 1 ? mcpServer(c.name) : CN[c.name]; }
function groupCalls(list, keyFn) {
  const g = new Map();
  for (const c of list) {
    const k = keyFn(c); let o = g.get(k);
    if (!o) g.set(k, o = { key: k, n: 0, err: 0, tools: new Map(), via: [0, 0, 0, 0], names: new Set(), sess: new Set(), last: 0 });
    o.n += c.n; o.err += c.err; o.tools.set(c.tool, (o.tools.get(c.tool) || 0) + c.n); o.via[c.via] += c.n;
    o.names.add(c.name); o.sess.add(c.s); o.last = Math.max(o.last, c.ts);
  }
  return [...g.values()].sort((a, b) => b.n - a.n);
}
function segGradient(parts, colorOf) {
  const tot = parts.reduce((a, p) => a + p[1], 0) || 1; let acc = 0;
  return parts.map(([k, v]) => { const s = acc / tot * 100; acc += v; return colorOf(k) + ' ' + s.toFixed(1) + '% ' + (acc / tot * 100).toFixed(1) + '%'; }).join(',');
}
function toolPills(m) { return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => '<span class="pill"><i class="dot" style="background:' + TOOL_COLORS[t] + '"></i>' + esc(TOOL_LABEL[t]) + '</span>').join(''); }
document.querySelectorAll('#callSeg button').forEach((b) => b.onclick = () => {
  state.callKind = +b.dataset.k; state.callFocus = null;
  document.querySelectorAll('#callSeg button').forEach((x) => x.classList.toggle('on', x === b)); renderCalls(currentCalls);
});
function renderDiagnostics(id,kind) {
  const el=$(id);if(!el)return;
  el.hidden=kind==='builtin';if(el.hidden){el.innerHTML='';return;}
  const rs=rangeStart(state.range),groups=(D.diagnostics||[]).filter(g=>g.kind===kind&&state.tools.has(g.tool)&&(kind==='command'?(!state.cmdFocus||g.target.split(' ')[0]===state.cmdFocus):(!state.callFocus||(kind==='mcp'?g.target.split('::')[0]:g.target)===state.callFocus))).map(g=>{
    const occurrences=g.occurrences.filter(o=>{const ss=S[o.s];const t=new Date(o.day.replace(/-/g,'/')).getTime()+o.h*36e5;return t>=rs&&(state.proj<0||ss.proj===state.proj);});
    return {...g,totalCount:g.count,count:occurrences.reduce((n,o)=>n+o.count,0)};
  }).filter(g=>g.count>0).sort((a,b)=>b.count-a.count);
  state.evidenceUI=state.evidenceUI||{};
  const ui=state.evidenceUI[id+':'+kind]||(state.evidenceUI[id+':'+kind]={open:false,query:'',page:0});
  const label=kind==='mcp'?'MCP':kind==='skill'?'Skill':'命令';
  const count=groups.reduce((n,g)=>n+g.count,0),num=n=>n.toLocaleString('zh-CN');
  const icon='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h5M8 16h3"/></svg>';
  const arrow='<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
  el.innerHTML='<details class="diag-panel"'+(ui.open?' open':'')+'><summary><span class="diag-icon">'+icon+'</span><span class="diag-heading"><strong>'+label+' 报错记录</strong><small>查看历史证据，交给 Agent 分析与优化</small></span><span class="diag-summary-meta num"><span><b>'+num(groups.length)+'</b> 类</span><span><b>'+num(count)+'</b> 次</span></span><span class="diag-toggle"><span class="diag-when-closed">展开记录</span><span class="diag-when-open">收起记录</span>'+arrow+'</span></summary><div class="diag-content"><div class="diag-toolbar"><input type="search" class="search diag-search" data-search aria-label="搜索'+label+'报错记录" placeholder="搜索名称、工具或错误摘要" value="'+esc(ui.query)+'"><span class="diag-caption">次数随筛选变化 · 样例来自全量日志<br>仅展示证据，不预设根因</span></div><div class="diag-grid" data-list></div><div class="diag-pager" data-pager></div></div></details>';
  const panel=el.querySelector('.diag-panel');panel.ontoggle=()=>{ui.open=panel.open;};
  const sampleHtml=(sample,i)=>{const src=sample.source;return '<div class="diag-source"><div class="diag-source-label">样例 '+(i+1)+' · '+esc(new Date(sample.at).toLocaleString('zh-CN'))+'</div><pre class="diag-evidence">'+esc(sample.excerpt||'只有错误状态，未提取到错误正文。')+'</pre><div class="diag-source-label">会话 '+esc(sample.sid||'未记录')+'</div>'+(src?'<div class="diag-source-label">'+esc(src.label)+'</div><p><a href="'+esc(src.viewer)+'" target="_blank" rel="noopener">查看原文定位 ↗</a>'+(src.editorUrl?' · <a href="'+esc(src.editorUrl)+'">VS Code 行跳转</a>':'')+'</p>':'<p class="diag-source-label">原文位置未采集，可按会话 ID 与时间定位。</p>')+'</div>';};
  const draw=()=>{
    const q=ui.query.trim().toLowerCase();
    const matches=groups.filter(g=>!q||[g.target,g.tool,g.exitCode==null?'':'退出码 '+g.exitCode,...g.samples.map(s=>s.excerpt||'')].join(' ').toLowerCase().includes(q));
    const size=6,pages=Math.max(1,Math.ceil(matches.length/size));ui.page=Math.max(0,Math.min(ui.page,pages-1));
    const items=matches.slice(ui.page*size,(ui.page+1)*size);
    el.querySelector('[data-list]').innerHTML=items.length?items.map(g=>{
      const sample=g.samples.find(s=>s.excerpt),source=g.samples.find(s=>s.source)?.source;
      return '<article class="diag-card"><div class="diag-card-head"><h3>'+esc(g.target)+'</h3><span class="diag-count num">'+num(g.count)+' 次</span></div><div class="diag-meta"><span>'+esc(TOOL_LABEL[g.tool]||g.tool)+'</span>'+(g.exitCode!=null?'<span>退出码 '+esc(g.exitCode)+'</span>':'')+'<span>'+g.samples.length+' 条样例</span></div><p class="diag-excerpt">'+esc(sample?.excerpt||'只有错误状态，暂无可提取的错误正文。')+'</p><div class="diag-actions"><button class="btn btn-sm diag-copy" data-diagnostic="'+esc(g.id)+'">复制分析提示词</button>'+(source?'<a class="diag-link" href="'+esc(source.viewer)+'" target="_blank" rel="noopener">查看原文 ↗</a>':'<span class="diag-caption">未采集原文位置</span>')+'</div><details class="diag-detail"><summary>样例详情与提示词</summary><div class="diag-detail-body"><p class="diag-caption">历史范围 '+esc(g.firstDay+' — '+g.lastDay)+'<br>分组内可能包含不同错误，样例不代表全部记录。</p>'+g.samples.map(sampleHtml).join('')+'<div class="diag-actions"><button class="btn btn-sm" data-locations="'+esc(g.id)+'">复制原文位置</button></div><details class="diag-prompt"><summary>预览完整分析提示词</summary><pre class="diag-evidence">'+esc(diagnosticPrompt(g))+'</pre></details></div></details></article>';
    }).join(''):'<div class="diag-empty">'+(groups.length?'没有匹配的报错记录，请换个关键词。':'当前范围没有已确认的报错记录。')+'</div>';
    el.querySelector('[data-pager]').innerHTML='<span role="status">'+(matches.length?'显示 '+num(ui.page*size+1)+'–'+num(Math.min((ui.page+1)*size,matches.length))+' / '+num(matches.length)+' 类':'0 类记录')+'</span>'+(pages>1?'<div class="diag-pages"><button class="btn btn-sm" data-prev'+(!ui.page?' disabled':'')+' aria-label="上一页报错记录">上一页</button><span class="num">'+(ui.page+1)+' / '+pages+'</span><button class="btn btn-sm" data-next'+(ui.page===pages-1?' disabled':'')+' aria-label="下一页报错记录">下一页</button></div>':'');
    el.querySelectorAll('[data-diagnostic]').forEach(btn=>btn.onclick=async()=>{const g=items.find(g=>g.id===btn.dataset.diagnostic);if(await copyText(diagnosticPrompt(g)))toast('分析提示词已复制，可交给其他 Agent');else toast('复制失败，请展开详情手动复制提示词');});
    el.querySelectorAll('[data-locations]').forEach(btn=>btn.onclick=async()=>{const g=items.find(g=>g.id===btn.dataset.locations);const loc=g.samples.map(s=>s.source?.label).filter(Boolean);if(!loc.length)return toast('未采集到原文位置，请按会话 ID 和时间定位');if(await copyText([...new Set(loc)].join('\n')))toast('原文位置已复制');else toast('复制失败，请从样例详情中手动复制位置');});
    const prev=el.querySelector('[data-prev]'),next=el.querySelector('[data-next]');
    if(prev)prev.onclick=()=>{ui.page--;draw();};if(next)next.onclick=()=>{ui.page++;draw();};
  };
  el.querySelector('[data-search]').oninput=e=>{ui.query=e.target.value;ui.page=0;draw();};
  draw();
}
function renderCalls(calls) {
  renderDiagnostics('callDiagnostics',state.callKind===2?'skill':state.callKind===1?'mcp':'builtin');
  const k = state.callKind;
  const list = calls.filter((c) => c.kind === k);
  const mcpAll = calls.filter((c) => c.kind === 1), skAll = calls.filter((c) => c.kind === 2);
  const total = sum(list, 'n'), err = sum(list, 'err'), known = sum(list, 'known');
  $('callsSub').textContent = (state.model >= 0 ? '工具调用不按模型筛选 · ' : '') + '失败率只按已知结果计算；Skill 包含明确调用、读取记录及包装层推断。未知结果不算成功。';
  const st = [
    ['MCP 调用', fmt(sum(mcpAll, 'n')), new Set(mcpAll.map((c) => mcpServer(c.name))).size + ' 个服务 · ' + new Set(mcpAll.map((c) => c.name)).size + ' 个工具'],
    ['Skill 使用记录', fmt(sum(skAll, 'n')), new Set(skAll.map((c) => c.name)).size + ' 个 Skill'],
    ['工具与 Skill 记录', fmt(sum(calls, 'n')), new Set(calls.map((c) => c.s)).size + ' 个会话'],
    [KIND_LABEL[k] + ' 已知结果失败率', known ? pctStr(pct(err, known)) : '未知', '已知 ' + fmt(known) + ' / 未知 ' + fmt(total-known) + ' · 失败 ' + fmt(err)],
  ];
  $('callStats').innerHTML = st.map((i) => '<div><div class="l">' + i[0] + '</div><div class="v">' + i[1] + '</div><div class="s">' + i[2] + '</div></div>').join('');
  // 排行
  const ranked = groupCalls(list, callGroupKey);
  $('callRankTitle').textContent = k === 1 ? '按 MCP 服务' : k === 2 ? '按 Skill' : '按工具名';
  $('callLegend').innerHTML = k === 2 ? VIA.map((v, i) => '<span><i class="dot" style="background:' + VIA_COLORS[i] + '"></i>' + v + '</span>').join('') : '<span>颜色表示调用来源工具</span>';
  const top = ranked.slice(0, 12);
  $('callRank').innerHTML = top.length ? top.map((g) => {
    const grad = k === 2 ? segGradient(g.via.map((v, i) => [i, v]).filter((x) => x[1] > 0), (i) => VIA_COLORS[i]) : segGradient([...g.tools.entries()].sort((a, b) => b[1] - a[1]), (t) => TOOL_COLORS[t]);
    const sub = k === 1 ? g.names.size + ' 个工具' : k === 2 ? g.via.map((v, i) => v ? VIA[i] + ' ' + fmt(v) : '').filter(Boolean).join(' · ') : '';
    return '<div class="bar-row' + (state.callFocus === g.key ? ' focus' : '') + '" data-k="' + esc(g.key) + '"><span class="n">' + esc(g.key) + '<small>' + esc(sub) + '</small></span><span class="v">' + fmt(g.n) + ' · ' + pctStr(pct(g.n, total)) +
      (g.err ? ' <em class="bad">失败 ' + fmt(g.err) + '</em>' : '') + '</span><span class="track"><i style="width:' + pct(g.n, top[0].n).toFixed(1) + '%;background:linear-gradient(90deg,' + grad + ')"></i></span></div>';
  }).join('') : '<div class="empty">当前筛选下没有' + KIND_LABEL[k] + '调用</div>';
  $('callRank').querySelectorAll('.bar-row').forEach((b) => b.onclick = () => { state.callFocus = state.callFocus === b.dataset.k ? null : b.dataset.k; renderCalls(currentCalls); });
  renderCallTrend(list, ranked);
  // 明细表
  const rowsList = state.callFocus ? list.filter((c) => callGroupKey(c) === state.callFocus) : list;
  const detail = groupCalls(rowsList, (c) => CN[c.name]).slice(0, 60);
  let head, body;
  if (k === 1) {
    head = '<th class="l">MCP 服务</th><th class="l">工具</th><th class="l">来源</th>';
    body = (g) => '<td class="l t">' + esc(g.key.split('::')[0]) + '</td><td class="l">' + esc(g.key.split('::')[1] || '(未知工具)') + '</td><td class="l">' + toolPills(g.tools) + '</td>';
  } else if (k === 2) {
    head = '<th class="l">Skill</th><th class="l">触发方式</th><th class="l">来源</th>';
    body = (g) => '<td class="l t">' + esc(g.key) + '</td><td class="l">' + g.via.map((v, i) => v ? '<span class="pill"><i class="dot" style="background:' + VIA_COLORS[i] + '"></i>' + VIA[i] + ' ' + fmt(v) + '</span>' : '').join('') + '</td><td class="l">' + toolPills(g.tools) + '</td>';
  } else {
    head = '<th class="l">工具</th><th class="l">来源</th>';
    body = (g) => '<td class="l t">' + esc(g.key) + '</td><td class="l">' + toolPills(g.tools) + '</td>';
  }
  $('callTbl').innerHTML = '<thead><tr>' + head + '<th>调用</th><th>失败</th><th>会话数</th><th>最近使用</th><th>占比</th></tr></thead><tbody>' +
    (detail.length ? detail.map((g) => '<tr>' + body(g) + '<td class="t">' + fmt(g.n) + '</td><td>' + (g.err ? '<span class="bad">' + fmt(g.err) + '</span>' : '0') + '</td><td>' + fmt(g.sess.size) + '</td><td>' + timeStr(g.last).slice(0, 10) +
      '</td><td><span class="pct"><i style="width:' + Math.max(2, pct(g.n, total) * 0.6).toFixed(1) + 'px"></i>' + pctStr(pct(g.n, total)) + '</span></td></tr>').join('')
      : '<tr><td colspan="8" class="empty">无数据</td></tr>') + '</tbody>';
  $('callTblSub').textContent = state.callFocus ? '已聚焦：' + state.callFocus + '（再次点击排行取消）' : '按调用次数排序，最多显示 60 项';
}
function renderCallTrend(list, ranked) {
  const el = $('callTrend'); const W = Math.max(280, el.clientWidth), H = 220;
  const rs = rangeStart(state.range);
  let buckets = [], unit = 'day';
  if (state.range === '24h') { unit = 'hour'; const h0 = new Date(NOW); h0.setMinutes(0, 0, 0); for (let i = 23; i >= 0; i--) buckets.push(h0.getTime() - i * 36e5); }
  else {
    let first = isFinite(rs) ? rs : (list.length ? sod(Math.min(...list.map((c) => c.ts))) : addDays(TODAY, -29));
    if (Math.round((TODAY - first) / DAY) + 1 > 120) { unit = 'week'; first = addDays(first, -((new Date(first).getDay() + 6) % 7)); for (let t = first; t <= TODAY; t = addDays(t, 7)) buckets.push(t); }
    else for (let t = first; t <= TODAY; t = addDays(t, 1)) buckets.push(t);
  }
  const idx = (ts) => {
    const i = unit === 'hour' ? Math.floor((ts - buckets[0]) / 36e5) : unit === 'day' ? Math.round((sod(ts) - buckets[0]) / DAY) : Math.floor((sod(ts) - buckets[0]) / (7 * DAY) + 1e-6);
    return i >= 0 && i < buckets.length ? i : -1;
  };
  const topKeys = ranked.slice(0, 5).map((g) => g.key);
  const series = topKeys.map((key, i) => ({ name: key, c: PALETTE[i], data: new Array(buckets.length).fill(0) }));
  if (ranked.length > 5) series.push({ name: '其他', c: OTHER, data: new Array(buckets.length).fill(0) });
  const pos = new Map(topKeys.map((key, i) => [key, i]));
  for (const c of list) { const i = idx(c.ts); if (i < 0) continue; const j = pos.has(callGroupKey(c)) ? pos.get(callGroupKey(c)) : series.length - 1; series[j].data[i] += c.n; }
  const tot = buckets.map((_, i) => series.reduce((a, s) => a + s.data[i], 0));
  if (!list.length) { el.innerHTML = '<div class="empty">无数据</div>'; return; }
  const ymax = niceMax(Math.max(...tot) * 1.05), pl = 44, pr = 8, pt = 8, pb = 24, iw = W - pl - pr, ih = H - pt - pb;
  const bw = iw / buckets.length, gap = Math.min(3, bw * 0.25);
  let g = '<g class="axis">';
  for (let q = 0; q <= 3; q++) { const v = ymax * q / 3, y = pt + ih - v / ymax * ih; g += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + y + '" y2="' + y + '" stroke="var(--grid)"/><text x="' + (pl - 8) + '" y="' + (y + 4) + '" text-anchor="end">' + fmt(v) + '</text>'; }
  const nl = Math.min(buckets.length, Math.max(2, Math.floor(iw / 80)));
  for (let q = 0; q < nl; q++) { const i = Math.round(q * (buckets.length - 1) / Math.max(1, nl - 1)); g += '<text x="' + (pl + i * bw + bw / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + (unit === 'hour' ? new Date(buckets[i]).getHours() + ':00' : mdStr(buckets[i])) + '</text>'; }
  g += '</g>';
  let bars = '';
  for (let i = 0; i < buckets.length; i++) {
    let y = pt + ih;
    for (const s of series) { const v = s.data[i]; if (!v) continue; const h = v / ymax * ih; y -= h; bars += '<rect x="' + (pl + i * bw + gap / 2).toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + Math.max(1, bw - gap).toFixed(1) + '" height="' + h.toFixed(1) + '" fill="' + s.c + '" rx="1.5"/>'; }
    bars += '<rect class="hit" data-i="' + i + '" x="' + (pl + i * bw) + '" y="' + pt + '" width="' + bw + '" height="' + ih + '" fill="transparent"/>';
  }
  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="display:block;width:100%;height:' + H + 'px">' + g + bars + '</svg>' +
    '<div class="slegend">' + series.map((s) => '<span><i class="dot" style="background:' + s.c + '"></i><em>' + esc(s.name) + '</em><b>' + fmt(s.data.reduce((a, b) => a + b, 0)) + '</b></span>').join('') + '</div>';
  const svg = el.firstChild;
  svg.onmousemove = (e) => {
    const i = e.target.dataset && e.target.dataset.i; if (i == null) return hideTip();
    const head = unit === 'hour' ? timeStr(buckets[i]) : unit === 'week' ? mdStr(buckets[i]) + ' 起一周' : cnDate(buckets[i]);
    showTip('<div class="h">' + head + ' · ' + fmt(tot[i]) + ' 次</div>' + series.filter((s) => s.data[i]).map((s) => tipRow(s.name, fmt(s.data[i]), s.c)).join(''), e);
  };
  svg.onmouseleave = hideTip;
}

// ---------- 命令执行
const XN = D.cmdNames || [];
const X = (D.cmds || []).map((r) => {
  const s = S[r[0]]; const [y, m, d] = D.days[r[2]].split('-').map(Number);
  return { s: r[0], tool: s.tool, proj: s.proj, name: r[1], prog: XN[r[1]].split(' ')[0], day: D.days[r[2]], h: r[3],
    ts: new Date(y, m - 1, d, r[3]).getTime(), code: r[4], n: r[5] };
});
const OK_C = '#10b981', BAD_C = '#f43f5e';
const BENIGN1 = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'diff', 'cmp', 'test', '[', '[[']);
function isFail(x) { return x.code !== 0 && (state.strict || !(x.code === 1 && BENIGN1.has(x.prog))); }
function exitMeaning(code, prog) {
  if (code === -1) return '失败（未记录退出码）';
  if (code === 1 && BENIGN1.has(prog)) return prog === 'diff' || prog === 'cmp' ? '有差异' : prog === 'test' || prog === '[' || prog === '[[' ? '条件为假' : '无匹配';
  const m = { 1: '一般错误', 2: '用法错误 / 参数不对', 124: '超时（timeout）', 126: '无执行权限', 127: '命令不存在', 128: '致命错误（如 git fatal）', 130: '被中断（Ctrl-C）', 137: '被强制结束（SIGKILL / 内存不足）', 139: '段错误', 141: '管道断开（SIGPIPE）', 143: '被终止（SIGTERM）', 254: '程序自定义错误', 255: '远程 / 程序致命错误' };
  return m[code] || (code > 128 && code < 160 ? '被信号 ' + (code - 128) + ' 结束' : '程序自定义错误');
}
function groupCmds(list, keyFn) {
  const g = new Map();
  for (const x of list) {
    const k = keyFn(x); let o = g.get(k);
    if (!o) g.set(k, o = { key: k, n: 0, bad: 0, tools: new Map(), subs: new Map(), codes: new Map(), sess: new Set(), last: 0 });
    o.n += x.n; if (isFail(x)) o.bad += x.n;
    o.tools.set(x.tool, (o.tools.get(x.tool) || 0) + x.n);
    o.subs.set(XN[x.name], (o.subs.get(XN[x.name]) || 0) + x.n);
    if (x.code !== 0) o.codes.set(x.code, (o.codes.get(x.code) || 0) + x.n);
    o.sess.add(x.s); o.last = Math.max(o.last, x.ts);
  }
  return [...g.values()];
}
function rateBar(ok, n) { const r = n ? ok / n * 100 : 0; return '<span class="rate"><i><b style="width:' + r.toFixed(1) + '%"></b></i>' + pctStr(r) + '</span>'; }
document.querySelectorAll('#cmdSeg button').forEach((b) => b.onclick = () => {
  state.cmdSort = b.dataset.s; document.querySelectorAll('#cmdSeg button').forEach((x) => x.classList.toggle('on', x === b)); renderCmds(currentCmds);
});
$('strictChk').onchange = (e) => { state.strict = e.target.checked; insCache = null; agentCache = null; renderCmds(currentCmds); };
function renderCmds(list) {
  renderDiagnostics('cmdDiagnostics','command');
  const n = sum(list, 'n'), bad = list.reduce((a, x) => a + (isFail(x) ? x.n : 0), 0);
  const progs = groupCmds(list, (x) => x.prog);
  $('cmdSub').textContent = '按程序归类（git / mvn / npm 等再细分子命令）；命令链归到第一个非 cd / export 的命令' + (state.model >= 0 ? ' · 不按模型筛选' : '');
  const byTool = groupCmds(list, (x) => x.tool).sort((a, b) => b.n - a.n);
  const st = [
    ['命令执行', fmt(n), progs.length + ' 种程序 · ' + new Set(list.map((x) => x.s)).size + ' 个会话'],
    ['成功率', pctStr(pct(n - bad, n)), state.strict ? '严格口径' : 'rg / grep 无匹配不计失败'],
    ['失败次数', fmt(bad), '失败率 ' + pctStr(pct(bad, n))],
    ['最常失败', progs.length ? progs.slice().sort((a, b) => b.bad - a.bad)[0].key : '–', progs.length ? '失败 ' + fmt(progs.slice().sort((a, b) => b.bad - a.bad)[0].bad) + ' 次' : ''],
  ];
  $('cmdStats').innerHTML = st.map((i) => '<div><div class="l">' + i[0] + '</div><div class="v">' + esc(i[1]) + '</div><div class="s">' + i[2] + '</div></div>').join('');
  $('cmdByTool').innerHTML = byTool.map((g) => '<span class="pill"><i class="dot" style="background:' + TOOL_COLORS[g.key] + '"></i>' + esc(TOOL_LABEL[g.key]) + ' <b>' + pctStr(pct(g.n - g.bad, g.n)) + '</b><span style="color:var(--dim)">· ' + fmt(g.n) + ' 次</span></span>').join('');
  // 排行
  let ranked = progs.slice();
  if (state.cmdSort === 'fail') ranked = ranked.filter((g) => g.n >= 10).sort((a, b) => b.bad / b.n - a.bad / a.n || b.n - a.n);
  else ranked.sort((a, b) => b.n - a.n);
  const top = ranked.slice(0, 14), maxN = Math.max(1, ...top.map((g) => g.n));
  $('cmdRank').innerHTML = top.length ? top.map((g) => {
    const subs = [...g.subs.entries()].sort((a, b) => b[1] - a[1]).filter((e) => e[0] !== g.key).slice(0, 3).map((e) => e[0].slice(g.key.length + 1)).join(' · ');
    const okW = pct(g.n - g.bad, maxN), badW = pct(g.bad, maxN);
    return '<div class="bar-row' + (state.cmdFocus === g.key ? ' focus' : '') + '" data-k="' + esc(g.key) + '"><span class="n">' + esc(g.key) + '<small>' + esc(subs) + '</small></span>' +
      '<span class="v">' + fmt(g.n) + ' 次 · <span style="color:' + (g.bad / g.n > 0.2 ? BAD_C : 'inherit') + '">成功率 ' + pctStr(pct(g.n - g.bad, g.n)) + '</span></span>' +
      '<span class="track" style="display:flex;gap:2px;background:none"><i style="width:' + okW.toFixed(1) + '%;background:' + OK_C + '"></i><i style="width:' + badW.toFixed(1) + '%;background:' + BAD_C + '"></i></span></div>';
  }).join('') : '<div class="empty">当前筛选下没有命令执行记录' + (state.cmdSort === 'fail' ? '（按失败率排序只看执行 ≥ 10 次的命令）' : '') + '</div>';
  $('cmdRank').querySelectorAll('.bar-row').forEach((b) => b.onclick = () => { state.cmdFocus = state.cmdFocus === b.dataset.k ? null : b.dataset.k; renderCmds(currentCmds); });
  const scoped = state.cmdFocus ? list.filter((x) => x.prog === state.cmdFocus) : list;
  renderCmdTrend(scoped);
  // 退出码分布
  const codes = new Map();
  for (const x of scoped) if (x.code !== 0) { const k = x.code + '|' + (x.code === 1 && BENIGN1.has(x.prog) ? 'b' : ''); codes.set(k, (codes.get(k) || 0) + x.n); }
  const ce = [...codes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const ctot = ce.reduce((a, e) => a + e[1], 0);
  $('cmdCodes').innerHTML = ce.length ? ce.map(([k, v]) => {
    const [c, b] = k.split('|'); const code = +c;
    return '<div class="code-row"><span class="code' + (b ? ' benign' : '') + '">' + (code === -1 ? '?' : code) + '</span><span class="n">' + esc(exitMeaning(code, b ? 'rg' : '')) + (b ? '<small>不计失败</small>' : '') + '</span><span class="v">' + fmt(v) + ' · ' + pctStr(pct(v, ctot)) + '</span></div>';
  }).join('') : '<div class="empty" style="padding:10px 0">没有非零退出码</div>';
  // 明细表
  const detail = groupCmds(scoped, (x) => XN[x.name]).sort((a, b) => b.n - a.n).slice(0, 60);
  $('cmdTblSub').textContent = state.cmdFocus ? '已聚焦：' + state.cmdFocus + '（再次点击排行取消）' : '按执行次数排序，最多显示 60 项';
  $('cmdTbl').innerHTML = '<thead><tr><th class="l">命令</th><th class="l">来源</th><th>执行</th><th>成功</th><th>失败</th><th>成功率</th><th class="l">常见退出码</th><th>会话数</th><th>最近执行</th></tr></thead><tbody>' +
    (detail.length ? detail.map((g) => '<tr><td class="l t"><code class="cmd">' + esc(g.key) + '</code></td><td class="l">' + toolPills(g.tools) + '</td><td class="t">' + fmt(g.n) + '</td><td>' + fmt(g.n - g.bad) + '</td><td>' +
      (g.bad ? '<span class="bad">' + fmt(g.bad) + '</span>' : '0') + '</td><td>' + rateBar(g.n - g.bad, g.n) + '</td><td class="l">' +
      [...g.codes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, v]) => '<span class="pill" title="' + esc(exitMeaning(c, g.key.split(' ')[0])) + '">' + (c === -1 ? '?' : c) + ' × ' + fmt(v) + '</span>').join('') +
      '</td><td>' + fmt(g.sess.size) + '</td><td>' + timeStr(g.last).slice(0, 10) + '</td></tr>').join('')
      : '<tr><td colspan="9" class="empty">无数据</td></tr>') + '</tbody>';
}
function renderCmdTrend(list) {
  const el = $('cmdTrend'); const W = Math.max(280, el.clientWidth), H = 190;
  if (!list.length) { el.innerHTML = '<div class="empty">无数据</div>'; return; }
  const rs = rangeStart(state.range);
  let buckets = [], unit = 'day';
  if (state.range === '24h') { unit = 'hour'; const h0 = new Date(NOW); h0.setMinutes(0, 0, 0); for (let i = 23; i >= 0; i--) buckets.push(h0.getTime() - i * 36e5); }
  else {
    let first = isFinite(rs) ? rs : sod(Math.min(...list.map((x) => x.ts)));
    if (Math.round((TODAY - first) / DAY) + 1 > 120) { unit = 'week'; first = addDays(first, -((new Date(first).getDay() + 6) % 7)); for (let t = first; t <= TODAY; t = addDays(t, 7)) buckets.push(t); }
    else for (let t = first; t <= TODAY; t = addDays(t, 1)) buckets.push(t);
  }
  const idx = (ts) => { const i = unit === 'hour' ? Math.floor((ts - buckets[0]) / 36e5) : unit === 'day' ? Math.round((sod(ts) - buckets[0]) / DAY) : Math.floor((sod(ts) - buckets[0]) / (7 * DAY) + 1e-6); return i >= 0 && i < buckets.length ? i : -1; };
  const ok = new Array(buckets.length).fill(0), bad = new Array(buckets.length).fill(0);
  for (const x of list) { const i = idx(x.ts); if (i < 0) continue; if (isFail(x)) bad[i] += x.n; else ok[i] += x.n; }
  const tot = ok.map((v, i) => v + bad[i]);
  const ymax = niceMax(Math.max(...tot) * 1.05), pl = 44, pr = 36, pt = 8, pb = 24, iw = W - pl - pr, ih = H - pt - pb;
  const bw = iw / buckets.length, gap = Math.min(3, bw * 0.25);
  let g = '<g class="axis">';
  for (let q = 0; q <= 3; q++) { const v = ymax * q / 3, y = pt + ih - v / ymax * ih; g += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + y + '" y2="' + y + '" stroke="var(--grid)"/><text x="' + (pl - 8) + '" y="' + (y + 4) + '" text-anchor="end">' + fmt(v) + '</text><text x="' + (W - pr + 6) + '" y="' + (y + 4) + '">' + Math.round(q / 3 * 100) + '%</text>'; }
  const nl = Math.min(buckets.length, Math.max(2, Math.floor(iw / 80)));
  for (let q = 0; q < nl; q++) { const i = Math.round(q * (buckets.length - 1) / Math.max(1, nl - 1)); g += '<text x="' + (pl + i * bw + bw / 2) + '" y="' + (H - 6) + '" text-anchor="middle">' + (unit === 'hour' ? new Date(buckets[i]).getHours() + ':00' : mdStr(buckets[i])) + '</text>'; }
  g += '</g>';
  let bars = '', pts = [];
  for (let i = 0; i < buckets.length; i++) {
    const x = pl + i * bw + gap / 2, w = Math.max(1, bw - gap);
    const hOk = ok[i] / ymax * ih, hBad = bad[i] / ymax * ih;
    if (ok[i]) bars += '<rect x="' + x.toFixed(1) + '" y="' + (pt + ih - hOk).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + hOk.toFixed(1) + '" fill="' + OK_C + '" opacity=".75" rx="1.5"/>';
    if (bad[i]) bars += '<rect x="' + x.toFixed(1) + '" y="' + (pt + ih - hOk - hBad).toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + hBad.toFixed(1) + '" fill="' + BAD_C + '" rx="1.5"/>';
    if (tot[i]) pts.push([pl + i * bw + bw / 2, pt + ih - ok[i] / tot[i] * ih]);
    bars += '<rect class="hit" data-i="' + i + '" x="' + (pl + i * bw) + '" y="' + pt + '" width="' + bw + '" height="' + ih + '" fill="transparent"/>';
  }
  const line = pts.length > 1 ? '<path d="' + monoPath(pts, true) + '" fill="none" stroke="var(--text)" stroke-width="1.4" opacity=".55" pointer-events="none"/>' : '';
  el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="display:block;width:100%;height:' + H + 'px">' + g + bars + line + '</svg>' +
    '<div class="slegend"><span><i class="dot" style="background:' + OK_C + '"></i><em>成功</em><b>' + fmt(ok.reduce((a, b) => a + b, 0)) + '</b></span><span><i class="dot" style="background:' + BAD_C + '"></i><em>失败</em><b>' + fmt(bad.reduce((a, b) => a + b, 0)) + '</b></span><span><i class="dot" style="background:var(--muted)"></i><em>成功率（右轴）</em></span></div>';
  const svg = el.firstChild;
  svg.onmousemove = (e) => {
    const i = e.target.dataset && e.target.dataset.i; if (i == null) return hideTip();
    const head = unit === 'hour' ? timeStr(buckets[i]) : unit === 'week' ? mdStr(buckets[i]) + ' 起一周' : cnDate(buckets[i]);
    showTip('<div class="h">' + head + '</div>' + tipRow('执行', fmt(tot[i])) + tipRow('成功', fmt(ok[i]), OK_C) + tipRow('失败', fmt(bad[i]), BAD_C) + tipRow('成功率', tot[i] ? pctStr(pct(ok[i], tot[i])) : '–'), e);
  };
  svg.onmouseleave = hideTip;
}

// ---------- 项目排行
function renderProjects(rows) {
  const g = new Map(), tools = new Map();
  for (const r of rows) { g.set(r.proj, (g.get(r.proj) || 0) + mval(r)); if (!tools.has(r.proj)) tools.set(r.proj, new Map()); const tm = tools.get(r.proj); tm.set(r.tool, (tm.get(r.tool) || 0) + r.tok); }
  const e = [...g.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const total = [...g.values()].reduce((a, b) => a + b, 0);
  if (!e.length) { $('projBars').innerHTML = '<div class="empty">无数据</div>'; return; }
  $('projBars').innerHTML = e.map(([p, v]) => {
    const tm = [...tools.get(p).entries()].sort((a, b) => b[1] - a[1]);
    const tt = tm.reduce((a, b) => a + b[1], 0);
    const grad = tm.map(([t, x], i) => { const s = tm.slice(0, i).reduce((a, b) => a + b[1], 0) / tt * 100; return TOOL_COLORS[t] + ' ' + s.toFixed(1) + '% ' + (s + x / tt * 100).toFixed(1) + '%'; }).join(',');
    return '<div class="bar-row" data-p="' + p + '" title="' + esc(D.projects[p]) + '"><span class="n">' + esc(base(D.projects[p])) + '<small>' + esc(D.projects[p]) + '</small></span><span class="v">' + mfmt(v) + ' · ' + pctStr(pct(v, total)) + '</span>' +
      '<span class="track"><i style="width:' + pct(v, e[0][1]).toFixed(1) + '%;background:linear-gradient(90deg,' + grad + ')"></i></span></div>';
  }).join('');
  $('projBars').querySelectorAll('.bar-row').forEach((b) => b.onclick = () => { state.proj = +b.dataset.p; state.page = 0; render(); scrollTo({ top: 0, behavior: 'smooth' }); });
}

// ---------- 活跃时段
function renderHours(rows) {
  const M = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const r of rows) { const wd = (new Date(r.ts).getDay() + 6) % 7; M[wd][r.h] += mval(r); }
  const hc = makeHeat(M.flat(), PAGE.heat, PAGE.heatMode);
  const C = 17, G = 4, P = C + G, L = 34, T = 4;
  let s = '';
  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  for (let d = 0; d < 7; d++) {
    s += '<text x="0" y="' + (T + d * P + C - 4) + '">' + names[d] + '</text>';
    for (let h = 0; h < 24; h++) s += '<rect class="hc" data-d="' + d + '" data-h="' + h + '" x="' + (L + h * P) + '" y="' + (T + d * P) + '" width="' + C + '" height="' + C + '" rx="3.5" fill="' + (hc(M[d][h]) || 'var(--cell)') + '"/>';
  }
  for (const h of [0, 6, 12, 18, 23]) s += '<text x="' + (L + h * P + C / 2) + '" y="' + (T + 7 * P + 12) + '" text-anchor="middle">' + h + '</text>';
  const W = L + 24 * P, H = T + 7 * P + 18;
  $('hours').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="axis">' + s + '</svg>';
  const svg = $('hours').firstChild;
  svg.onmousemove = (e) => { const t = e.target; if (!t.dataset || t.dataset.d == null) return hideTip(); showTip('<div class="h">' + names[t.dataset.d] + ' ' + t.dataset.h + ':00–' + t.dataset.h + ':59</div>' + tipRow(state.metric === 'cost' ? '预估费用' : 'Token', mfmt(M[t.dataset.d][t.dataset.h])), e); };
  svg.onmouseleave = hideTip;
}

// ---------- 工具用量
function renderToolTable() {
  const g = new Map();
  const get = (t) => { let o = g.get(t); if (!o) g.set(t, o = { t, tok: 0, cost: 0, calls: 0, inp: 0, cr: 0, cw: 0, sess: new Set(), models: new Map(), mcp: 0, skill: 0, cmdN: 0, cmdBad: 0 }); return o; };
  for (const r of currentRows) { const o = get(r.tool); o.tok += r.tok; o.cost += r.cost; o.calls += r.calls; o.inp += r.inp; o.cr += r.cr; o.cw += r.cw; o.sess.add(r.s); o.models.set(r.model, (o.models.get(r.model) || 0) + r.tok); }
  for (const c of currentCalls) { const o = get(c.tool); if (c.kind === 1) o.mcp += c.n; else if (c.kind === 2) o.skill += c.n; o.sess.add(c.s); }
  for (const x of currentCmds) { const o = get(x.tool); o.cmdN += x.n; if (isFail(x)) o.cmdBad += x.n; }
  const list = [...g.values()].sort((a, b) => b.tok - a.tok), tot = list.reduce((a, o) => a + o.tok, 0), solo = state.tools.size === 1;
  $('toolTbl').innerHTML = '<thead><tr><th class="l">工具</th><th>Token</th><th>占比</th><th>预估费用</th><th>模型调用</th><th>会话</th><th>缓存命中</th><th class="l">主要模型</th><th>MCP</th><th>Skill</th><th>命令成功率</th></tr></thead><tbody>' +
    (list.length ? list.map((o) => {
      const top = [...o.models.entries()].sort((a, b) => b[1] - a[1]);
      return '<tr class="tt-row" data-t="' + o.t + '" title="' + (solo ? '点击恢复全部工具' : '点击只看这个工具') + '"><td class="l t"><span class="pill"><i class="dot" style="background:' + TOOL_COLORS[o.t] + '"></i>' + esc(TOOL_LABEL[o.t]) + '</span></td>' +
        '<td class="t">' + fmt(o.tok) + '</td><td><span class="pct"><i style="width:' + Math.max(2, pct(o.tok, tot) * 0.6).toFixed(1) + 'px;background:' + TOOL_COLORS[o.t] + '"></i>' + pctStr(pct(o.tok, tot)) + '</span></td>' +
        '<td>' + usd(o.cost) + '</td><td>' + fmt(o.calls) + '</td><td>' + fmt(o.sess.size) + '</td><td>' + pctStr(pct(o.cr, o.cr + o.inp + o.cw)) + '</td>' +
        '<td class="l">' + (top.length ? esc(D.models[top[0][0]]) + (top.length > 1 ? ' <span style="color:var(--dim)">+' + (top.length - 1) + '</span>' : '') : '–') + '</td>' +
        '<td>' + fmt(o.mcp) + '</td><td>' + fmt(o.skill) + '</td><td>' + (o.cmdN ? rateBar(o.cmdN - o.cmdBad, o.cmdN) : '–') + '</td></tr>';
    }).join('') : '<tr><td colspan="11" class="empty">无数据</td></tr>') + '</tbody>';
  $('toolTbl').querySelectorAll('tr[data-t]').forEach((tr) => tr.onclick = () => {
    const t = tr.dataset.t; state.tools = solo && state.tools.has(t) ? new Set(presentTools) : new Set([t]); state.page = 0; render();
  });
}

// ---------- 模型明细
function renderModels(rows) {
  const g = new Map();
  for (const r of rows) {
    let o = g.get(r.model); if (!o) g.set(r.model, o = { m: r.model, tools: new Set(), calls: 0, inp: 0, out: 0, cr: 0, cw: 0, tok: 0, cost: 0 });
    o.tools.add(r.tool); for (const f of ['calls', 'inp', 'out', 'cr', 'cw', 'tok', 'cost']) o[f] += r[f];
  }
  const list = [...g.values()].sort((a, b) => b.tok - a.tok);
  const total = list.reduce((a, b) => a + b.tok, 0);
  $('modelSub').textContent = list.length + ' 个模型' + (D.unpriced.length ? ' · 未定价：' + D.unpriced.slice(0, 6).join('、') + (D.unpriced.length > 6 ? ' 等' : '') : '');
  $('modelTbl').innerHTML = '<thead><tr><th class="l">模型</th><th class="l">工具</th><th>调用</th><th>输入</th><th>输出</th><th>缓存读</th><th>缓存写</th><th>总 Token</th><th>预估费用</th><th>占比</th></tr></thead><tbody>' +
    (list.length ? list.map((o) => '<tr data-m="' + o.m + '" style="cursor:pointer"><td class="l t"><i class="dot" style="background:' + modelColor.get(o.m) + ';margin-right:8px"></i>' + esc(D.models[o.m]) + '</td><td class="l">' +
      [...o.tools].map((t) => '<span class="pill"><i class="dot" style="background:' + TOOL_COLORS[t] + '"></i>' + esc(TOOL_LABEL[t]) + '</span>').join('') + '</td><td>' + fmt(o.calls) + '</td><td>' + fmt(o.inp) + '</td><td>' + fmt(o.out) + '</td><td>' + fmt(o.cr) + '</td><td>' + fmt(o.cw) +
      '</td><td class="t">' + fmt(o.tok) + '</td><td>' + usd(o.cost) + '</td><td><span class="pct"><i style="width:' + Math.max(2, pct(o.tok, total) * 0.6).toFixed(1) + 'px"></i>' + pctStr(pct(o.tok, total)) + '</span></td></tr>').join('')
      : '<tr><td colspan="10" class="empty">无数据</td></tr>') + '</tbody>';
  $('modelTbl').querySelectorAll('tbody tr[data-m]').forEach((tr) => tr.onclick = () => { state.model = state.model === +tr.dataset.m ? -1 : +tr.dataset.m; state.page = 0; render(); });
}

// ---------- 会话明细
const SESS_COLS = [
  ['tool', '工具', 'l'], ['title', '会话', 'l'], ['proj', '项目', 'l'], ['model', '主要模型', 'l'], ['end', '最近活动', ''],
  ['calls', '调用', ''], ['mcp', 'MCP', ''], ['skill', 'Skill', ''], ['inp', '输入', ''], ['out', '输出', ''], ['cache', '缓存', ''], ['tok', '总 Token', ''], ['cost', '预估费用', ''],
];
let lastSessions = [];
function newSess(g, si) {
  const s = S[si]; const o = { s, tool: s.tool, title: s.title || '', proj: D.projects[s.proj] || '', models: new Map(), start: Infinity, end: 0, calls: 0, inp: 0, out: 0, cache: 0, tok: 0, cost: 0, mcp: 0, skill: 0 };
  g.set(si, o); return o;
}
function sessionAgg(rows, calls) {
  const g = new Map();
  for (const r of rows) {
    let o = g.get(r.s);
    if (!o) o = newSess(g, r.s);
    o.models.set(r.model, (o.models.get(r.model) || 0) + r.tok);
    o.start = Math.min(o.start, r.ts); o.end = Math.max(o.end, r.ts + 36e5 - 1);
    o.calls += r.calls; o.inp += r.inp; o.out += r.out; o.cache += r.cr + r.cw; o.tok += r.tok; o.cost += r.cost;
  }
  for (const c of calls || []) {
    const o = g.get(c.s) || newSess(g, c.s);
    if (c.kind === 1) o.mcp += c.n; else if (c.kind === 2) o.skill += c.n;
    o.start = Math.min(o.start, c.ts); o.end = Math.max(o.end, c.ts + 36e5 - 1);
  }
  for (const o of g.values()) { o.model = o.models.size ? D.models[[...o.models.entries()].sort((a, b) => b[1] - a[1])[0][0]] : '–'; o.end = Math.min(o.end, o.s.end || o.end); }
  return [...g.values()];
}
function renderSessions(rows) {
  let list = sessionAgg(rows, currentCalls);
  const q = state.q.trim().toLowerCase();
  if (q) list = list.filter((o) => (o.title + ' ' + o.proj + ' ' + o.s.id + ' ' + [...o.models.keys()].map((m) => D.models[m]).join(' ')).toLowerCase().includes(q));
  const k = state.sort, dir = state.dir;
  list.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir; });
  lastSessions = list;
  const PS = 15, pages = Math.max(1, Math.ceil(list.length / PS)); state.page = Math.min(state.page, pages - 1);
  const view = list.slice(state.page * PS, state.page * PS + PS);
  $('sessSub').textContent = list.length + ' 个会话';
  let taskBox=$('taskGroups');if(!taskBox){taskBox=document.createElement('details');taskBox.id='taskGroups';$('sessTbl').parentElement.after(taskBox);}
  const tasks=(D.taskGroups||[]).filter(g=>g.sessions.some(si=>list.some(o=>o.s.id===S[si].id)));
  taskBox.innerHTML=tasks.length?'<summary>主会话与子代理任务汇总（全量快照范围） · '+tasks.length+' 个任务</summary><table><thead><tr><th>任务</th><th>会话</th><th>含子代理 Token</th><th>估算费用</th></tr></thead><tbody>'+tasks.map(g=>'<tr><td>'+esc(g.title)+'</td><td>'+g.sessions.length+'</td><td>'+fmt(g.tok)+'</td><td>'+usd(g.costCny)+'</td></tr>').join('')+'</tbody></table>':'';
  $('sessTbl').innerHTML = '<thead><tr>' + SESS_COLS.map(([f, n, c]) => '<th class="' + c + '" data-f="' + f + '">' + n + (state.sort === f ? (state.dir > 0 ? ' ↑' : ' ↓') : '') + '</th>').join('') + '</tr></thead><tbody>' +
    (view.length ? view.map((o) => '<tr><td class="l"><span class="pill"><i class="dot" style="background:' + TOOL_COLORS[o.tool] + '"></i>' + esc(TOOL_LABEL[o.tool]) + '</span></td>' +
      '<td class="l"><span class="ttl" title="' + esc(o.title) + '">' + esc(o.title || '(无标题)') + '</span><span class="sid">' + esc(o.s.id) + (((D.sessionMeta || {})[o.tool+'\0'+o.s.id] || {}).parentId ? ' · 子代理，父会话 '+esc(D.sessionMeta[o.tool+'\0'+o.s.id].parentId) : '') + '</span></td>' +
      '<td class="l" title="' + esc(o.proj) + '">' + esc(base(o.proj)) + '</td><td class="l">' + esc(o.model) + (o.models.size > 1 ? ' <span style="color:var(--dim)">+' + (o.models.size - 1) + '</span>' : '') + '</td>' +
      '<td>' + timeStr(o.end) + '</td><td>' + fmt(o.calls) + '</td><td>' + (o.mcp ? fmt(o.mcp) : '<span style="color:var(--dim)">0</span>') + '</td><td>' + (o.skill ? fmt(o.skill) : '<span style="color:var(--dim)">0</span>') + '</td><td>' + fmt(o.inp) + '</td><td>' + fmt(o.out) + '</td><td>' + fmt(o.cache) + '</td><td class="t">' + fmt(o.tok) + '</td><td>' + usd(o.cost) + '</td></tr>').join('')
      : '<tr><td colspan="13" class="empty">没有匹配的会话</td></tr>') + '</tbody>';
  $('sessTbl').querySelectorAll('th').forEach((th) => th.onclick = () => {
    const f = th.dataset.f; if (state.sort === f) state.dir = -state.dir; else { state.sort = f; state.dir = ['title', 'proj', 'model', 'tool'].includes(f) ? 1 : -1; }
    renderSessions(currentRows);
  });
  $('pager').innerHTML = '<span>第 ' + (state.page + 1) + ' / ' + pages + ' 页</span><span class="btn-row"><button class="btn btn-sm" id="pgPrev"' + (state.page ? '' : ' disabled') + '>上一页</button><button class="btn btn-sm" id="pgNext"' + (state.page < pages - 1 ? '' : ' disabled') + '>下一页</button></span>';
  $('pgPrev').onclick = () => { state.page--; renderSessions(currentRows); };
  $('pgNext').onclick = () => { state.page++; renderSessions(currentRows); };
}
let searchTimer;
$('sessSearch').oninput = (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.q = e.target.value; state.page = 0; renderSessions(currentRows); }, 150); };

// ---------- 导出
$('exportBtn').onclick = () => {
  const head = ['tool', 'session_id', 'title', 'project', 'main_model', 'last_active', 'calls', 'mcp_calls', 'skill_calls', 'input', 'output', 'cache', 'total_tokens', 'est_cost_cny'];
  const q = (v) => '"' + (typeof v==='string' && /^[=+@\-\t\r]/.test(v) ? "'"+v : String(v)).replace(/"/g, '""') + '"';
  const list = state.tab === 'sessions' ? lastSessions : sessionAgg(currentRows, currentCalls);
  const lines = [head.join(',')].concat(list.map((o) => [TOOL_LABEL[o.tool], o.s.id, o.title, o.proj, o.model, timeStr(o.end), o.calls, o.mcp, o.skill, o.inp, o.out, o.cache, o.tok, o.cost.toFixed(4)].map(q).join(',')));
  const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'token-usage-' + dkey(new Date()) + '.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('已导出 ' + list.length + ' 个会话');
};

// ---------- 页脚
function renderFoot() {
  const src = Object.entries(D.sources).filter(([, s]) => s.calls || s.toolCalls).map(([t, s]) => '<div title="' + esc(s.paths.join('\n')) + '"><span class="' + (s.paths.length ? 'ok' : 'miss') + '">●</span> ' + esc(TOOL_LABEL[t]) + '：' +
    (s.paths.length ? s.files + ' 个文件 · ' + fmt(s.calls) + ' 次调用' + (s.errors.length ? ' · <span style="color:var(--danger)">' + s.errors.length + ' 个错误</span>' : '') : '未找到本地数据') + '</div>').join('');
  $('foot').innerHTML = '<div class="foot-note">以上数据均为根据本地日志的大概统计计算，费用为估算，具体以各平台实际账单与用量为准。</div><div>数据来源</div><div class="src">' + src + '</div>' +
    'v' + (D.skillVersion || '旧版') + ' · 生成于 ' + timeStr(D.generatedAt) + (D.filter.since ? '，统计起点 ' + D.filter.since : '') + '。所有数据只在本机读取，页面不联网。<br>' + (D.quality ? '采集质量：读取异常 '+D.quality.readErrors+' · 无法解析记录 '+D.quality.malformedLines+' · 包装层推断 '+D.quality.inferredCalls+'。<br>' : '') + (D.costCoverage ? '定价覆盖：日志金额覆盖 '+fmt(D.costCoverage.loggedTokens)+' Token · 单价估算 '+fmt(D.costCoverage.estimatedTokens)+' · 未定价 '+fmt(D.costCoverage.unknownTokens)+'。<br>' : '') +
    'Token 总量 = 未缓存输入 + 输出 + 缓存读 + 缓存写（输出含推理）。<br>费用以人民币计：单价内置于脚本，取自 models.dev 官方厂商价（美元 / 百万 Token，采集于 ' + esc(CUR.updated_at || '') + '），按 1 USD = ' + CUR.usd_cny + ' CNY 换算；' +
    '工具日志自带金额（opencode / pi / omp）时优先使用。上下文超过 200K 的阶梯价未计入。可用 <code>--rate</code> 指定汇率，或在 <code>~/.token-usage/pricing.json</code> 中覆盖单价。';
}

// ---------- 分享卡片（Canvas 绘制，导出 PNG）
const FONTS = {
  sans: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif',
  serif: '"Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC", SimSun, serif',
  mono: 'ui-monospace, "SF Mono", Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
};
// 卡片主题采用声明式格式，内置主题、文件主题（Agent 生成）和用户自建主题共用同一套结构
const CARD_BUILTIN = [
  { kind: 'card-theme', id: 'midnight', name: '暗夜', font: 'sans',
    colors: { text: '#f4f4f5', muted: '#a1a1aa', dim: '#71717a', accent: '#60a5fa', panel: 'rgba(255,255,255,0.045)', stroke: 'rgba(255,255,255,0.08)', track: 'rgba(255,255,255,0.07)', empty: 'rgba(255,255,255,0.06)' },
    heat: ['#1c2846', '#60a5fa'], heatMode: 'smooth', palette: ['#3b82f6', '#0ea5e9', '#8b5cf6', '#10b981', '#f59e0b', '#f43f5e'],
    background: { type: 'solid', colors: ['#0b0b0c'], glows: [{ x: 0.85, y: 0.03, r: 520, color: 'rgba(59,130,246,0.18)' }, { x: 0.07, y: 0.97, r: 460, color: 'rgba(139,92,246,0.10)' }], pattern: 'none' } },
  { kind: 'card-theme', id: 'github', name: 'GitHub', font: 'sans',
    colors: { text: '#e6edf3', muted: '#9198a1', dim: '#6e7681', accent: '#3fb950', panel: '#151b23', stroke: '#30363d', track: '#21262d', empty: '#212830' },
    heat: ['#0e4429', '#006d32', '#26a641', '#39d353'], heatMode: 'steps', palette: ['#3fb950', '#2f81f7', '#a371f7', '#d29922', '#f85149', '#39c5cf'],
    background: { type: 'solid', colors: ['#0d1117'], glows: [], pattern: 'none' } },
  { kind: 'card-theme', id: 'github-light', name: 'GitHub 浅色', font: 'sans',
    colors: { text: '#1f2328', muted: '#59636e', dim: '#818b98', accent: '#1a7f37', panel: '#f6f8fa', stroke: '#d1d9e0', track: '#eaeef2', empty: '#ebedf0' },
    heat: ['#9be9a8', '#40c463', '#30a14e', '#216e39'], heatMode: 'steps', palette: ['#1a7f37', '#0969da', '#8250df', '#9a6700', '#cf222e', '#1b7c83'],
    background: { type: 'solid', colors: ['#ffffff'], glows: [], pattern: 'none' } },
  { kind: 'card-theme', id: 'aurora', name: '极光', font: 'sans',
    colors: { text: '#ffffff', muted: 'rgba(255,255,255,0.78)', dim: 'rgba(255,255,255,0.55)', accent: '#a5f3fc', panel: 'rgba(255,255,255,0.10)', stroke: 'rgba(255,255,255,0.16)', track: 'rgba(255,255,255,0.14)', empty: 'rgba(255,255,255,0.10)' },
    heat: ['#463c96', '#a5f3fc'], heatMode: 'smooth', palette: ['#a5f3fc', '#f0abfc', '#fde68a', '#86efac', '#fca5a5', '#c4b5fd'],
    background: { type: 'linear', angle: 135, colors: ['#1e1b4b', '#4c1d95', '#0e7490'], glows: [{ x: 0.2, y: 0.15, r: 520, color: 'rgba(236,72,153,0.35)' }, { x: 0.9, y: 0.55, r: 600, color: 'rgba(34,211,238,0.28)' }, { x: 0.3, y: 0.95, r: 500, color: 'rgba(250,204,21,0.14)' }], pattern: 'none' } },
  { kind: 'card-theme', id: 'paper', name: '纸感', font: 'sans', titleFont: 'serif',
    colors: { text: '#1c1917', muted: '#57534e', dim: '#a8a29e', accent: '#c2410c', panel: '#fffdf8', stroke: '#e7e0d0', track: '#efe8da', empty: '#efe8da' },
    heat: ['#fae1c8', '#c2410c'], heatMode: 'smooth', palette: ['#c2410c', '#0f766e', '#7c3aed', '#b45309', '#be123c', '#1d4ed8'],
    background: { type: 'solid', colors: ['#f5f1e8'], glows: [], pattern: 'grain', patternColor: 'rgba(120,100,60,0.035)' } },
  { kind: 'card-theme', id: 'terminal', name: '终端', font: 'mono', labelPrefix: '# ', kicker: '$ token-usage --report',
    colors: { text: '#d1fae5', muted: '#86efac', dim: '#4d7c5f', accent: '#22c55e', panel: 'rgba(34,197,94,0.05)', stroke: 'rgba(34,197,94,0.25)', track: 'rgba(34,197,94,0.12)', empty: 'rgba(34,197,94,0.08)' },
    heat: ['#143c1e', '#4ade80'], heatMode: 'smooth', palette: ['#22c55e', '#a3e635', '#2dd4bf', '#facc15', '#4ade80', '#86efac'],
    background: { type: 'solid', colors: ['#050a06'], glows: [{ x: 0.5, y: 0, r: 700, color: 'rgba(34,197,94,0.10)' }], pattern: 'scanline', patternColor: 'rgba(34,197,94,0.035)' } },
  { kind: 'card-theme', id: 'neon', name: '霓虹', font: 'sans',
    colors: { text: '#fdf4ff', muted: '#f0abfc', dim: '#a78bba', accent: '#f472b6', panel: 'rgba(255,255,255,0.05)', stroke: 'rgba(244,114,182,0.35)', track: 'rgba(255,255,255,0.08)', empty: 'rgba(255,255,255,0.07)' },
    heat: ['#461950', '#22d3ee'], heatMode: 'smooth', palette: ['#f472b6', '#22d3ee', '#a78bfa', '#facc15', '#34d399', '#fb7185'],
    background: { type: 'linear', angle: 180, colors: ['#0f0c29', '#24124a', '#0b0620'], glows: [{ x: 1, y: 0, r: 620, color: 'rgba(244,114,182,0.30)' }, { x: 0, y: 0.7, r: 560, color: 'rgba(34,211,238,0.22)' }], pattern: 'grid', patternColor: 'rgba(244,114,182,0.08)' } },
];
const CARD_SECTIONS = [
  ['advice', '点评与建议', true],
  ['hero', 'Token 与费用', true], ['score', '评分与画像', true], ['roast', '锐评一句话', false], ['badges', '成就徽章', true], ['stats', '核心指标', true], ['heat', '用量天际线', true], ['tools', '工具占比', true],
  ['models', '常用模型', true], ['projects', '项目排行', false], ['mcp', 'MCP 排行', true], ['skills', 'Skill 排行', true], ['cmds', '命令成功率', true],
];
/** 合并继承的内置主题并补全缺省值 */
function resolveCard(spec) {
  const baseT = CARD_BUILTIN.find((b) => b.id === (spec.extends || 'midnight')) || CARD_BUILTIN[0];
  const t = Object.assign({}, baseT, spec);
  t.colors = Object.assign({}, baseT.colors, spec.colors || {});
  t.background = Object.assign({}, baseT.background, spec.background || {});
  if (spec.background && spec.background.colors && !spec.background.glows) t.background.glows = [];
  t.heat = Array.isArray(spec.heat) && spec.heat.length ? spec.heat : baseT.heat;
  t.palette = Array.isArray(spec.palette) && spec.palette.length ? spec.palette : baseT.palette;
  t.heatMode = t.heatMode === 'steps' ? 'steps' : 'smooth';
  t.fontCss = FONTS[t.font] || t.font || FONTS.sans; t.titleCss = FONTS[t.titleFont] || t.titleFont || t.fontCss;
  return t;
}
let myCardThemes = loadList('cardThemes');
function allCardThemes() {
  const files = [];
  for (const o of FILE_THEMES) {
    const k = themeKind(o);
    if (k === 'card-theme') files.push(Object.assign({}, o, { id: o.id || 'file-' + (o.name || 'card'), source: 'file' }));
    else if (k === 'card-template' && o.theme) files.push(Object.assign({}, o.theme, { id: o.theme.id || 'file-' + (o.name || 'tpl'), name: o.theme.name || o.name, source: 'file', template: o }));
  }
  return CARD_BUILTIN.map((t) => Object.assign({ builtin: true }, t)).concat(files, myCardThemes);
}
function findCard(id) { return allCardThemes().find((t) => t.id === id) || CARD_BUILTIN[0]; }

function glow(c, x, y, r, color) { const g = c.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, color); g.addColorStop(1, 'rgba(0,0,0,0)'); c.fillStyle = g; c.fillRect(x - r, y - r, r * 2, r * 2); }
function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
function fitText(c, s, maxW) { s = String(s); if (c.measureText(s).width <= maxW) return s; while (s.length > 1 && c.measureText(s + '…').width > maxW) s = s.slice(0, -1); return s + '…'; }
function paintBackground(c, w, h, T) {
  const bg = T.background, cols = (bg.colors && bg.colors.length ? bg.colors : ['#0b0b0c']);
  if (bg.type === 'linear' && cols.length > 1) {
    const a = ((+bg.angle || 135) - 90) * Math.PI / 180, L = Math.abs(w * Math.cos(a)) + Math.abs(h * Math.sin(a));
    const g = c.createLinearGradient(w / 2 - Math.cos(a) * L / 2, h / 2 - Math.sin(a) * L / 2, w / 2 + Math.cos(a) * L / 2, h / 2 + Math.sin(a) * L / 2);
    cols.forEach((col, i) => g.addColorStop(i / (cols.length - 1), col)); c.fillStyle = g;
  } else if (bg.type === 'radial' && cols.length > 1) {
    const g = c.createRadialGradient(w / 2, h * 0.25, 0, w / 2, h * 0.25, Math.max(w, h) * 0.9);
    cols.forEach((col, i) => g.addColorStop(i / (cols.length - 1), col)); c.fillStyle = g;
  } else c.fillStyle = cols[0];
  c.fillRect(0, 0, w, h);
  for (const gl of bg.glows || []) glow(c, (+gl.x || 0) * w, (+gl.y || 0) * h, +gl.r || 500, gl.color || 'rgba(255,255,255,0.1)');
  const pc = bg.patternColor || alpha(T.colors.text, 0.05);
  if (bg.pattern === 'grain') { c.fillStyle = pc; for (let i = 0; i < w * h / 2200; i++) c.fillRect((i * 97) % w, (i * 57 + i * i) % h, 2, 2); }
  else if (bg.pattern === 'scanline') { c.fillStyle = pc; for (let y = 0; y < h; y += 4) c.fillRect(0, y, w, 1); }
  else if (bg.pattern === 'dots') { c.fillStyle = pc; for (let y = 18; y < h; y += 36) for (let x = 18; x < w; x += 36) { c.beginPath(); c.arc(x, y, 2, 0, Math.PI * 2); c.fill(); } }
  else if (bg.pattern === 'grid') { c.strokeStyle = pc; c.lineWidth = 1; for (let x = 0; x < w; x += 54) { c.beginPath(); c.moveTo(x, h * 0.72); c.lineTo(w / 2 + (x - w / 2) * 3, h); c.stroke(); } for (let i = 0; i < 12; i++) { const y = h * 0.72 + (h * 0.28) * Math.pow(i / 12, 1.8); c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke(); } }
}

const share = { theme: 'midnight', name: '', subtitle: '', sections: {}, showCost: true };
try { const saved = JSON.parse(store.get('share') || 'null'); if (saved) Object.assign(share, saved); } catch (e) { /* 忽略 */ }
for (const [id, , def] of CARD_SECTIONS) if (!(id in share.sections)) share.sections[id] = def;
function saveShare() { store.set('share', JSON.stringify(share)); }

function cardData() {
  const rows = currentRows, calls = currentCalls, cmds = currentCmds;
  const g = (list, key, f) => { const m = new Map(); for (const r of list) m.set(r[key], (m.get(r[key]) || 0) + (typeof f === 'function' ? f(r) : r[f])); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
  const tok = sum(rows, 'tok'), inp = sum(rows, 'inp'), cr = sum(rows, 'cr'), cw = sum(rows, 'cw');
  const days = new Set(rows.filter((r) => r.tok > 0).map((r) => r.day));
  const sorted = [...days].sort(); let best = 0, cur = 0, prev = null;
  for (const k of sorted) { const t = new Date(k.replace(/-/g, '/')).getTime(); cur = prev !== null && Math.round((t - prev) / DAY) === 1 ? cur + 1 : 1; prev = t; if (cur > best) best = cur; }
  const span = state.range === '24h' ? 1 : state.range === 'all' ? (sorted.length ? Math.round((TODAY - new Date(sorted[0].replace(/-/g, '/')).getTime()) / DAY) + 1 : 1) : { '7d': 7, '30d': 30, '90d': 90 }[state.range];
  const heat = new Map(); for (const r of baseRows()) heat.set(r.day, (heat.get(r.day) || 0) + r.tok);
  const progs = new Map(); let cmdN = 0, cmdBad = 0;
  for (const x of cmds) { const o = progs.get(x.prog) || [0, 0]; o[0] += x.n; cmdN += x.n; if (isFail(x)) { o[1] += x.n; cmdBad += x.n; } progs.set(x.prog, o); }
  const toolsSel = state.tools.size === presentTools.length ? '全部工具' : [...state.tools].map((t) => TOOL_LABEL[t]).join(' / ');
  return {
    ins: currentInsights(),
    tok, cost: sum(rows, 'cost'), calls: sum(rows, 'calls'), sessions: new Set(rows.map((r) => r.s)).size, activeDays: days.size, streak: best,
    avg: tok / span, hit: pct(cr, cr + inp + cw), heat,
    range: RANGE_LABEL[state.range] + ' · ' + toolsSel + (state.proj >= 0 ? ' · ' + base(D.projects[state.proj]) : '') + (state.model >= 0 ? ' · ' + D.models[state.model] : ''),
    tools: g(rows, 'tool', 'tok').map(([k, v]) => ({ name: TOOL_LABEL[k], v, color: TOOL_COLORS[k] })),
    models: g(rows, 'model', 'tok').slice(0, 5).map(([k, v]) => ({ name: D.models[k], v, text: fmt(v) })),
    projects: g(rows, 'proj', 'tok').slice(0, 5).map(([k, v]) => ({ name: base(D.projects[k]), v, text: fmt(v) })),
    mcp: g(calls.filter((c) => c.kind === 1), 'name', 'n').reduce((m, [k, v]) => { const s = mcpServer(k); m.set(s, (m.get(s) || 0) + v); return m; }, new Map()),
    skills: g(calls.filter((c) => c.kind === 2), 'name', 'n').slice(0, 5).map(([k, v]) => ({ name: CN[k], v, text: fmt(v) + ' 次' })),
    cmdN, cmdBad,
    cmds: [...progs.entries()].sort((a, b) => b[1][0] - a[1][0]).slice(0, 5).map(([k, [n, bad]]) => ({ name: k, v: n, rate: pct(n - bad, n), text: fmt(n) + ' 次 · ' + pctStr(pct(n - bad, n)) })),
  };
}

// 每个区块：{ h: 高度, draw(ctx, y) }；统一宽度 1080
const CW = 1080, CP = 64, IW = CW - CP * 2;
function drawCard(spec, d) {
  const T = resolveCard(spec), K = T.colors;
  const F = (w, size, fam) => w + ' ' + size + 'px ' + (fam || T.fontCss);
  const mcpList = [...d.mcp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => ({ name: k, v, text: fmt(v) + ' 次' }));
  const blocks = [];
  const sec = (id) => share.sections[id];
  const listBlock = (title, items, barColor) => ({ h: 92 + items.length * 74, draw(c, y) {
    panel(c, y, this.h); label(c, title, y + 58);
    const max = Math.max(1, ...items.map((i) => i.v));
    items.forEach((it, i) => {
      const yy = y + 104 + i * 74;
      c.font = F('500', 30); c.fillStyle = K.text; c.textAlign = 'left'; c.fillText(fitText(c, it.name, IW - 360), CP + 40, yy);
      c.font = F('400', 28); c.fillStyle = K.muted; c.textAlign = 'right'; c.fillText(it.text, CW - CP - 40, yy); c.textAlign = 'left';
      rr(c, CP + 40, yy + 16, IW - 80, 10, 5); c.fillStyle = K.track; c.fill();
      rr(c, CP + 40, yy + 16, Math.max(10, (IW - 80) * it.v / max), 10, 5); c.fillStyle = barColor ? barColor(it, i) : T.palette[i % T.palette.length]; c.fill();
    });
  } });
  function panel(c, y, h) { rr(c, CP, y, IW, h, 28); c.fillStyle = K.panel; c.fill(); c.lineWidth = 2; c.strokeStyle = K.stroke; c.stroke(); }
  function label(c, s, y) { c.font = F('500', 26); c.fillStyle = K.dim; c.textAlign = 'left'; c.fillText((T.labelPrefix || '') + s, CP + 40, y); }

  blocks.push({ h: 250, draw(c, y) {
    const date = new Date(); const ds = date.getFullYear() + '.' + String(date.getMonth() + 1).padStart(2, '0') + '.' + String(date.getDate()).padStart(2, '0');
    c.font = F('600', 24); c.fillStyle = K.accent; c.fillText(fitText(c, T.kicker || 'AI CODING REPORT · ' + ds, IW - 140), CP, y + 40);
    c.font = F('700', 68, T.titleCss); c.fillStyle = K.text; c.fillText(fitText(c, share.name || D.user || '我', IW - 140), CP, y + 130);
    c.font = F('400', 30); c.fillStyle = K.muted; c.fillText(fitText(c, share.subtitle || '的 AI 编码用量报告', IW), CP, y + 182);
    c.font = F('400', 24); c.fillStyle = K.dim; c.fillText(fitText(c, d.range, IW), CP, y + 226);
    const x0 = CW - CP - 96; rr(c, x0, y + 10, 96, 96, 24); c.fillStyle = K.panel; c.fill(); c.strokeStyle = K.stroke; c.lineWidth = 2; c.stroke();
    c.lineCap = 'round'; c.lineWidth = 11; c.strokeStyle = K.accent;
    [[28, 78, 58], [48, 78, 36], [68, 78, 50]].forEach(([x, y1, y2]) => { c.beginPath(); c.moveTo(x0 + x, y + y1); c.lineTo(x0 + x, y + y2 - 14); c.stroke(); });
    c.lineCap = 'butt';
  } });
  if (sec('hero')) blocks.push({ h: 290, draw(c, y) {
    panel(c, y, 290);
    const half = share.showCost ? IW / 2 : IW;
    label(c, 'Token 总量', y + 62);
    c.font = F('300', 112); c.fillStyle = K.text; c.fillText(fmt(d.tok), CP + 40, y + 190);
    c.font = F('400', 26); c.fillStyle = K.muted; c.fillText('日均 ' + fmt(d.avg) + ' · 缓存命中 ' + pctStr(d.hit), CP + 40, y + 248);
    if (share.showCost) {
      c.strokeStyle = K.stroke; c.lineWidth = 2; c.beginPath(); c.moveTo(CP + half, y + 40); c.lineTo(CP + half, y + 250); c.stroke();
      c.font = F('500', 26); c.fillStyle = K.dim; c.fillText((T.labelPrefix || '') + '预估费用', CP + half + 40, y + 62);
      c.font = F('300', 96); c.fillStyle = K.accent; c.fillText(fitText(c, usd(d.cost), half - 70), CP + half + 40, y + 186);
      c.font = F('400', 26); c.fillStyle = K.muted; c.fillText('人民币 · 估算值', CP + half + 40, y + 248);
    }
  } });
  if (sec('score') && d.ins) blocks.push({ h: 350, draw(c, y) {
    const ins = d.ins, col = ins.score >= 85 ? '#10b981' : ins.score >= 70 ? K.accent : '#f59e0b';
    panel(c, y, 350);
    c.font = F('400', 22); c.fillStyle = K.muted; c.fillText(fitText(c, (d.ins.agent ? 'Agent 点评 · ' + d.ins.scope : '规则估算 · ' + d.range), IW - 80), CP + 40, y + 320);
    const cx = CP + 150, cy = y + 150, r = 100;
    c.lineWidth = 18; c.lineCap = 'round';
    c.beginPath(); c.arc(cx, cy, r, 0, Math.PI * 2); c.strokeStyle = K.track; c.stroke();
    c.beginPath(); c.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ins.score / 100); c.strokeStyle = col; c.stroke(); c.lineCap = 'butt';
    c.textAlign = 'center'; c.font = F('300', 72); c.fillStyle = K.text; c.fillText(String(ins.score), cx, cy + 14);
    c.font = F('500', 24); c.fillStyle = K.muted; c.fillText(ins.grade + ' 级', cx, cy + 52); c.textAlign = 'left';
    const x0 = CP + 300, w0 = CW - CP - 40 - x0;
    c.font = F('500', 26); c.fillStyle = K.dim; c.fillText((T.labelPrefix || '') + '综合评分与画像' + (ins.verdict ? ' · ' + ins.verdict : '') + (ins.roleName ? ' · ' + ins.roleName : ''), x0, y + 62);
    c.font = F('600', 40, T.titleCss); c.fillStyle = K.text; c.fillText(fitText(c, ins.title, w0), x0, y + 70 + 44);
    let tx = x0, ty = y + 160;
    c.font = F('500', 24);
    for (const t of ins.tags.slice(0, 6)) {
      const tw = c.measureText(t).width + 32;
      if (tx + tw > x0 + w0) { tx = x0; ty += 50; if (ty > y + 250) break; }
      rr(c, tx, ty, tw, 40, 12); c.fillStyle = alpha(K.accent, 0.16); c.fill();
      c.fillStyle = K.text; c.fillText(t, tx + 16, ty + 28); tx += tw + 10;
    }
  } });
  // 锐评一句话：只画 headline、最多 4 个标签与档位梗名，不画 roasts[] 正文
  const roastCard = sec('roast') && d.ins && d.ins.roast && typeof d.ins.roast.headline === 'string' && d.ins.roast.headline ? d.ins.roast : null;
  if (roastCard) {
    const rTags = (Array.isArray(roastCard.tags) ? roastCard.tags : []).slice(0, 4);
    blocks.push({ h: 238 + (rTags.length ? 64 : 0), draw(c, y) {
      panel(c, y, this.h); label(c, '锐评一句话' + (roastCard.tier ? ' · ' + roastCard.tier : ''), y + 58);
      c.font = F('600', 34, T.titleCss); c.fillStyle = K.text;
      let line = '', row = 0; const chars = [...String(roastCard.headline)];
      for (const [i, ch] of chars.entries()) { if (c.measureText(line + ch).width > IW - 80) { if (row === 2) { line = fitText(c, line + chars.slice(i).join(''), IW - 80); break; } c.fillText(line, CP + 40, y + 112 + row * 46); line = ''; row++; } line += ch; }
      if (line) c.fillText(line, CP + 40, y + 112 + row * 46);
      let tx = CP + 40; const ty = y + 230; c.font = F('500', 24);
      for (const t of rTags) { const s0 = String(t), tw = c.measureText(s0).width + 32; if (tx + tw > CW - CP - 40) break; rr(c, tx, ty, tw, 40, 12); c.fillStyle = alpha(K.accent, 0.16); c.fill(); c.fillStyle = K.text; c.fillText(s0, tx + 16, ty + 28); tx += tw + 10; }
    } });
  }
  if (sec('advice') && d.ins) {
    const advice = (d.ins.issues || []).slice(0, 2);
    blocks.push({h:250 + advice.length*146,draw(c,y){
      panel(c,y,this.h);label(c,d.ins.agent?'Agent 点评与建议':'规则建议',y+58);
      const paragraph=(text,yy,limit)=>{c.font=F('400',24);let line='',row=0;const chars=[...String(text||'')];for(const [index,ch] of chars.entries()){if(c.measureText(line+ch).width>IW-80){c.fillText(line,CP+40,yy+row*36);line='';if(++row>=limit-1){const rest=chars.slice(index).join('');c.fillText(fitText(c,rest,IW-80),CP+40,yy+row*36);return;}}line+=ch;}if(line)c.fillText(line,CP+40,yy+row*36);};
      c.fillStyle=K.muted;paragraph(d.ins.summary,y+110,3);
      advice.forEach((item,i)=>{const yy=y+240+i*146;c.font=F('500',26);c.fillStyle=K.text;c.fillText(fitText(c,item.title,IW-80),CP+40,yy);c.fillStyle=K.muted;paragraph(item.advice,yy+40,2);});
    }});
  }
  if (sec('badges') && d.ins) {
    const top = d.ins.badges.filter((b) => b.tier > 0).sort((a, b) => Number(b.source === 'agent') - Number(a.source === 'agent') || b.tier - a.tier || b.progress - a.progress).slice(0, 6);
    if (top.length) blocks.push({ h: 110 + Math.ceil(top.length / 3) * 236, draw(c, y) {
      panel(c, y, this.h);
      const bs = d.ins.badgeSummary;
      label(c, (d.ins.agent ? 'Agent 点评 · ' : '') + (d.ins.level ? 'Lv.' + d.ins.level.level + ' ' + d.ins.level.rank + ' · ' : '') + '成就徽章 · ' + [[4, '炫彩'], [3, '金'], [2, '银'], [1, '铜']].filter((e) => bs[e[0]]).map((e) => e[1] + ' ' + bs[e[0]]).join(' · '), y + 58);
      const cw0 = (IW - 80) / 3;
      top.forEach((b, i) => {
        const cx = CP + 40 + cw0 * (i % 3) + cw0 / 2, cy = y + 150 + Math.floor(i / 3) * 236, r = 52;
        let fill;
        if (b.tier === 4 && c.createConicGradient) { fill = c.createConicGradient(0, cx, cy); ['#FF5F6D', '#FFC371', '#47E5BC', '#3FA9F5', '#A66CFF', '#FF5F6D'].forEach((col, k) => fill.addColorStop(k / 5, col)); }
        else { const st = { 4: ['#FF5F6D', '#A66CFF'], 3: ['#B8860B', '#F7D774'], 2: ['#8A94A3', '#E6EBF1'], 1: ['#8C4A1E', '#D9955B'] }[b.tier]; fill = c.createLinearGradient(cx - r, cy - r, cx + r, cy + r); fill.addColorStop(0, st[0]); fill.addColorStop(0.55, st[1]); fill.addColorStop(1, st[0]); }
        c.beginPath(); c.arc(cx, cy, r, 0, Math.PI * 2); c.fillStyle = fill; c.fill();
        c.beginPath(); c.arc(cx, cy, r - 7, 0, Math.PI * 2); c.fillStyle = K.panel.indexOf('rgba') === 0 ? mix(T.background.colors[0], K.text, 0.06) : K.panel; c.fill();
        c.textAlign = 'center'; c.font = '44px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif'; c.fillText(b.icon, cx, cy + 16);
        c.font = F('600', 26); c.fillStyle = K.text; c.fillText(fitText(c, b.name + ' · ' + b.tierName, cw0 - 16), cx, cy + r + 38);
        c.font = F('400', 20); c.fillStyle = K.dim; c.fillText(fitText(c, b.value, cw0 - 16), cx, cy + r + 66);
        c.font = F('400', 18); c.fillStyle = K.muted; c.fillText(fitText(c, b.desc || '', cw0 - 16), cx, cy + r + 94);
        c.textAlign = 'left';
      });
    } });
  }
  if (sec('stats')) blocks.push({ h: 344, draw(c, y) {
    const items = [['调用次数', fmt(d.calls)], ['会话数', fmt(d.sessions)], ['活跃天数', d.activeDays + ' 天'], ['最长连续', d.streak + ' 天'],
      ['命令成功率', d.cmdN ? pctStr(pct(d.cmdN - d.cmdBad, d.cmdN)) : '–'], ['MCP 调用', fmt([...d.mcp.values()].reduce((a, b) => a + b, 0))]];
    const bw = (IW - 40) / 3, bh = 162;
    items.forEach(([l, v], i) => {
      const x = CP + (i % 3) * (bw + 20), yy = y + Math.floor(i / 3) * (bh + 20);
      rr(c, x, yy, bw, bh, 24); c.fillStyle = K.panel; c.fill(); c.strokeStyle = K.stroke; c.lineWidth = 2; c.stroke();
      c.font = F('500', 24); c.fillStyle = K.dim; c.fillText(l, x + 30, yy + 52);
      c.font = F('500', 54); c.fillStyle = K.text; c.fillText(fitText(c, v, bw - 60), x + 30, yy + 124);
    });
  } });
  const firstDay = [...d.heat.keys()].sort()[0];
  const cWeeks = state.heatSpan === 'year' ? 53 : Math.min(53, Math.max(heatWeeks(firstDay ? new Date(firstDay.replace(/-/g, '/')).getTime() : Infinity), Math.floor((IW - 80) / 38)));
  const cPitch = Math.min(38, (IW - 80) / cWeeks);
  if (sec('heat')) blocks.push({ h: 150 + 7 * cPitch, draw(c, y) {
    panel(c, y, this.h); label(c, '用量天际线 · 最近 ' + cWeeks + ' 周', y + 58);
    const weeks = cWeeks, L = CP + 40, top = y + 96, pitch = cPitch, cs = pitch * 0.8;
    const lastSat = addDays(TODAY, 6 - new Date(TODAY).getDay()), start = addDays(lastSat, -weeks * 7 + 1);
    const hc = makeHeat([...d.heat.values()], T.heat, T.heatMode, 0.12);
    let lastM = -9;
    for (let w = 0; w < weeks; w++) for (let k = 0; k < 7; k++) {
      const t = addDays(start, w * 7 + k); const x = L + w * pitch, yy = top + 26 + k * pitch;
      if (k === 0) { const dt = new Date(t); if ((dt.getDate() <= 7 || w === 0) && w - lastM >= (pitch > 26 ? 2 : 4)) { c.font = F('400', 18); c.fillStyle = K.dim; c.fillText((dt.getMonth() + 1) + '月', x, top + 10); lastM = w; } }
      if (t > TODAY) continue;
      const v = d.heat.get(dkey(new Date(t))) || 0;
      rr(c, x, yy, cs, cs, Math.min(pitch > 26 ? 7 : 4, cs / 3));
      c.fillStyle = hc(v) || K.empty; c.fill();
    }
  } });
  if (sec('tools') && d.tools.length) blocks.push({ h: 124 + Math.ceil(d.tools.length / 3) * 48, draw(c, y) {
    panel(c, y, this.h); label(c, '工具占比', y + 58);
    const tot = d.tools.reduce((a, t) => a + t.v, 0) || 1; let x = CP + 40; const bw = IW - 80;
    d.tools.forEach((t, i) => { const w = Math.max(6, bw * t.v / tot - (i < d.tools.length - 1 ? 4 : 0)); rr(c, x, y + 80, w, 18, 6); c.fillStyle = t.color; c.fill(); x += bw * t.v / tot; });
    d.tools.forEach((t, i) => {
      const lx = CP + 40 + (i % 3) * (bw / 3), ly = y + 146 + Math.floor(i / 3) * 48;
      c.beginPath(); c.arc(lx + 8, ly - 9, 8, 0, Math.PI * 2); c.fillStyle = t.color; c.fill();
      c.font = F('400', 26); c.fillStyle = K.muted; c.fillText(fitText(c, t.name + '  ' + pctStr(pct(t.v, tot)), bw / 3 - 40), lx + 26, ly);
    });
  } });
  if (sec('models') && d.models.length) blocks.push(listBlock('常用模型', d.models));
  if (sec('projects') && d.projects.length) blocks.push(listBlock('项目排行', d.projects));
  if (sec('mcp') && mcpList.length) blocks.push(listBlock('MCP 服务', mcpList));
  if (sec('skills') && d.skills.length) blocks.push(listBlock('Skill', d.skills));
  if (sec('cmds') && d.cmds.length) blocks.push(listBlock('命令 · 成功率 ' + pctStr(pct(d.cmdN - d.cmdBad, d.cmdN)), d.cmds, (it) => it.rate >= 90 ? '#10b981' : it.rate >= 75 ? '#f59e0b' : '#f43f5e'));
  blocks.push({ h: 150, draw(c, y) {
    c.strokeStyle = K.stroke; c.lineWidth = 2; c.beginPath(); c.moveTo(CP, y + 30); c.lineTo(CW - CP, y + 30); c.stroke();
    c.font = F('400', 24); c.fillStyle = K.dim;
    const right = '通过 AI 用量洞察 Skill 生成', rw = c.measureText(right).width;
    c.textAlign = 'left'; c.fillText(fitText(c, 'Claude Code · Codex · opencode · ZCode · pi · omp', IW - rw - 40), CP, y + 80);
    c.textAlign = 'right'; c.fillText(right, CW - CP, y + 80); c.textAlign = 'left';
    c.font = F('400', 21); c.fillStyle = K.dim; c.fillText(fitText(c, '数据为本地日志的大概统计计算，费用为估算，具体以实际为准' + (roastCard ? ' · 锐评仅针对使用习惯' : ''), IW), CP, y + 122);
  } });
  const GAP = 28;
  const H = CP + blocks.reduce((a, b) => a + b.h + GAP, 0) - GAP + 24;
  const cv = document.createElement('canvas'); cv.width = CW; cv.height = H;
  const c = cv.getContext('2d'); c.textBaseline = 'alphabetic';
  paintBackground(c, CW, H, T);
  let y = CP;
  for (const b of blocks) { b.draw(c, y); y += b.h + GAP; }
  return cv;
}

function download(cv, name) {
  return new Promise((res) => cv.toBlob((b) => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); res(); }, 'image/png'));
}

// ---------- 卡片主题编辑器
const FONT_OPTS = [['sans', '无衬线'], ['serif', '衬线'], ['mono', '等宽']];
const CARD_FIELDS = [
  ['name', '名称', 'text'], ['extends', '基于', 'select', CARD_BUILTIN.map((b) => [b.id, b.name])],
  ['font', '正文字体', 'select', FONT_OPTS], ['titleFont', '标题字体', 'select', FONT_OPTS],
  ['bgType', '背景', 'select', [['solid', '纯色'], ['linear', '线性渐变'], ['radial', '径向渐变']]],
  ['bg0', '背景色 1', 'color'], ['bg1', '背景色 2', 'color'], ['bg2', '背景色 3', 'color'], ['angle', '渐变角度', 'range', 0, 360],
  ['pattern', '纹理', 'select', [['none', '无'], ['grain', '纸张颗粒'], ['scanline', '扫描线'], ['dots', '圆点'], ['grid', '透视网格']]],
  ['glows', '光晕', 'select', [['keep', '保留'], ['none', '去掉']]],
  ['text', '文字', 'color'], ['muted', '次要文字', 'color'], ['dim', '弱化文字', 'color'], ['accent', '强调色', 'color'],
  ['panel', '面板色', 'color'], ['panelA', '面板不透明度', 'range', 0, 100], ['stroke', '描边色', 'color'], ['strokeA', '描边不透明度', 'range', 0, 100],
  ['heat0', '热力图 1', 'color'], ['heat1', '热力图 2', 'color'], ['heat2', '热力图 3', 'color'], ['heat3', '热力图 4', 'color'],
  ['heatMode', '热力图过渡', 'select', [['smooth', '渐变'], ['steps', '分档（GitHub 风格）']]],
  ['pal0', '配色 1', 'color'], ['pal1', '配色 2', 'color'], ['pal2', '配色 3', 'color'], ['pal3', '配色 4', 'color'], ['pal4', '配色 5', 'color'], ['pal5', '配色 6', 'color'],
];
let cardDraft = null;
function cardToDraft(spec) {
  const T = resolveCard(spec), K = T.colors, bg = T.background, cols = bg.colors || ['#000000'], h = heat4(T.heat, T.heatMode);
  const d = { id: T.id, name: T.name, extends: spec.extends || (CARD_BUILTIN.some((b) => b.id === T.id) ? T.id : 'midnight'), font: T.font in FONTS ? T.font : 'sans',
    titleFont: (T.titleFont || T.font) in FONTS ? (T.titleFont || T.font) : 'sans', bgType: bg.type || 'solid',
    bg0: toHex(cols[0]), bg1: toHex(cols[1] || cols[0]), bg2: toHex(cols[2] || cols[1] || cols[0]), angle: +bg.angle || 135, pattern: bg.pattern || 'none',
    glows: (bg.glows || []).length ? 'keep' : 'none', _glows: bg.glows || [], _patternColor: bg.patternColor,
    text: toHex(K.text), muted: toHex(K.muted), dim: toHex(K.dim), accent: toHex(K.accent),
    panel: toHex(K.panel), panelA: Math.round(rgba(K.panel)[3] * 100), stroke: toHex(K.stroke), strokeA: Math.round(rgba(K.stroke)[3] * 100),
    heat0: h[0], heat1: h[1], heat2: h[2], heat3: h[3], heatMode: T.heatMode, labelPrefix: T.labelPrefix, kicker: T.kicker };
  T.palette.slice(0, 6).forEach((c, i) => { d['pal' + i] = toHex(c); });
  for (let i = 0; i < 6; i++) if (!d['pal' + i]) d['pal' + i] = '#888888';
  return d;
}
function draftToCard(d, id) {
  const cols = d.bgType === 'solid' ? [d.bg0] : [d.bg0, d.bg1, d.bg2];
  const spec = { kind: 'card-theme', id: id || d.id, name: d.name || '我的卡片主题', font: d.font, titleFont: d.titleFont,
    colors: { text: d.text, muted: d.muted, dim: d.dim, accent: d.accent, panel: alpha(d.panel, d.panelA / 100), stroke: alpha(d.stroke, d.strokeA / 100),
      track: alpha(d.text, 0.09), empty: alpha(d.text, 0.07) },
    heat: [d.heat0, d.heat1, d.heat2, d.heat3], heatMode: d.heatMode, palette: [0, 1, 2, 3, 4, 5].map((i) => d['pal' + i]),
    background: { type: d.bgType, colors: cols, angle: +d.angle, glows: d.glows === 'keep' ? d._glows : [], pattern: d.pattern, patternColor: d._patternColor } };
  if (d.labelPrefix) spec.labelPrefix = d.labelPrefix;
  if (d.kicker) spec.kicker = d.kicker;
  return spec;
}
function renderCardEditor() {
  if (!cardDraft) cardDraft = cardToDraft(findCard(share.theme));
  $('cardFields').innerHTML = CARD_FIELDS.map((f) => fieldHtml('cd', f, cardDraft[f[0]])).join('');
  $('cardFields').querySelectorAll('[data-k]').forEach((el) => el.oninput = () => {
    const k = el.dataset.k;
    if (k === 'extends') { const keepName = cardDraft.name; cardDraft = cardToDraft(findCard(el.value)); cardDraft.name = keepName; cardDraft.extends = el.value; renderCardEditor(); }
    else cardDraft[k] = el.value;
    previewDraft = draftToCard(cardDraft); clearTimeout(shareTimer); shareTimer = setTimeout(renderShare, 60);
  });
  const mine = myCardThemes.some((t) => t.id === share.theme);
  $('cardSave').textContent = mine ? '保存修改' : '保存为新主题'; $('cardDelete').hidden = !mine; disarm($('cardDelete'));
}
let previewDraft = null;
$('cardEditor').ontoggle = () => { if ($('cardEditor').open) { cardDraft = null; renderCardEditor(); } else { previewDraft = null; renderShare(); } };
function saveCardAsNew() {
  const spec = draftToCard(cardDraft, newId('card'));
  if (CARD_BUILTIN.some((b) => b.name === spec.name)) spec.name += ' · 自定义';
  myCardThemes.push(spec); saveList('cardThemes', myCardThemes); share.theme = spec.id; saveShare(); previewDraft = null; cardDraft = null;
  renderCardEditor(); renderShare(); toast('已保存卡片主题「' + spec.name + '」');
}
$('cardSave').onclick = () => {
  const i = myCardThemes.findIndex((t) => t.id === share.theme); if (i < 0) return saveCardAsNew();
  myCardThemes[i] = draftToCard(cardDraft, share.theme); saveList('cardThemes', myCardThemes); previewDraft = null; renderShare(); toast('已保存');
};
$('cardDelete').onclick = () => {
  const i = myCardThemes.findIndex((t) => t.id === share.theme); if (i < 0) return;
  if (!armed($('cardDelete'))) return;
  myCardThemes.splice(i, 1); saveList('cardThemes', myCardThemes); share.theme = 'midnight'; saveShare(); previewDraft = null; cardDraft = null;
  renderCardEditor(); renderShare(); toast('已删除');
};

// ---------- 导入：页面主题 / 卡片主题 / 卡片模板，支持单个或数组
function importAny(obj) {
  const items = Array.isArray(obj) ? obj : Array.isArray(obj && obj.themes) ? obj.themes : [obj];
  const done = [];
  for (const o of items) {
    const k = themeKind(o);
    if (k === 'page-theme') {
      const spec = Object.assign({}, o, { kind: 'page-theme', id: newId('my'), builtin: undefined, source: undefined });
      myPageThemes.push(spec); saveList('pageThemes', myPageThemes); applyPageTheme(spec, true); done.push('页面主题「' + (spec.name || '未命名') + '」');
    } else if (k === 'card-theme' || k === 'card-template') {
      const th = k === 'card-template' ? o.theme : o;
      if (th) {
        const spec = Object.assign({}, th, { kind: 'card-theme', id: newId('card'), builtin: undefined, source: undefined, template: undefined });
        spec.name = spec.name || o.name || '导入的主题';
        myCardThemes.push(spec); saveList('cardThemes', myCardThemes); share.theme = spec.id;
      }
      if (k === 'card-template') {
        if (o.sections && typeof o.sections === 'object') for (const [id] of CARD_SECTIONS) if (id in o.sections) share.sections[id] = !!o.sections[id];
        if ('showCost' in o) share.showCost = !!o.showCost;
        if (typeof o.subtitle === 'string') share.subtitle = o.subtitle;
      }
      saveShare(); done.push((k === 'card-template' ? '卡片模板「' : '卡片主题「') + (o.name || (th && th.name) || '未命名') + '」');
    }
  }
  if (!done.length) throw new Error('没有识别到主题或模板');
  if (!$('themeModal').hidden) { renderPageThemes(); pageDraft = null; renderPageEditor(); render(); }
  if (!$('shareModal').hidden) openShare();
  return '已导入：' + done.join('、');
}
function currentTemplate() {
  const t = findCard(share.theme);
  const theme = draftToCard(cardToDraft(t), t.id); theme.name = t.name;
  return { kind: 'card-template', version: 1, name: t.name + ' 模板', theme, sections: Object.assign({}, share.sections), showCost: share.showCost, subtitle: share.subtitle };
}
$('tplCopy').onclick = async () => { const ok = await copyText('TKU-TPL:' + b64e(JSON.stringify(currentTemplate()))); if (ok) flashDone($('tplCopy')); toast(ok ? '模板代码已复制，别人粘贴导入即可' : '复制失败，请改用下载'); };
$('tplImport').onclick = () => { if (!$('tplImportText').value.trim()) return $('tplImportFile').click(); try { toast(importAny(parseShared($('tplImportText').value))); $('tplImportText').value = ''; } catch (e) { toast('导入失败：' + e.message); } };
$('tplImportFile').onchange = async (e) => { try { toast(importAny(parseShared(await readFileText(e.target)))); } catch (err) { toast('导入失败：' + err.message); } e.target.value = ''; };

// ---------- 分享面板
let shareData = null, shareTimer;
function renderShare() {
  const spec = previewDraft || findCard(share.theme);
  const cv = drawCard(spec, shareData);
  const box = $('sharePreview'); box.innerHTML = ''; cv.className = 'share-canvas'; box.appendChild(cv);
  $('shareThumbs').innerHTML = '';
  for (const t of allCardThemes()) {
    const b = document.createElement('button'); b.className = 'thumb' + (t.id === share.theme ? ' on' : ''); b.title = t.name + (t.source === 'file' ? '（来自主题文件）' : t.builtin ? '' : '（我的主题）');
    const full = t.id === share.theme && !previewDraft ? cv : drawCard(t, shareData);
    const tc = document.createElement('canvas'); tc.width = 132; tc.height = 170;
    const ctx = tc.getContext('2d'); const s = 132 / full.width; ctx.drawImage(full, 0, 0, full.width, Math.min(full.height, 170 / s), 0, 0, 132, Math.min(170, full.height * s));
    b.appendChild(tc); const sp = document.createElement('span'); sp.textContent = t.name; b.appendChild(sp);
    if (!t.builtin) { const bd = document.createElement('i'); bd.className = 'badge'; bd.textContent = t.source === 'file' ? '文件' : '我的'; b.appendChild(bd); }
    b.onclick = () => {
      share.theme = t.id;
      if (t.template) { const o = t.template; if (o.sections) for (const [id] of CARD_SECTIONS) if (id in o.sections) share.sections[id] = !!o.sections[id]; if ('showCost' in o) share.showCost = !!o.showCost; if (typeof o.subtitle === 'string') share.subtitle = o.subtitle; syncShareInputs(); }
      saveShare(); previewDraft = null; cardDraft = null; if ($('cardEditor').open) renderCardEditor(); renderShare();
    };
    $('shareThumbs').appendChild(b);
  }
}
function syncShareInputs() {
  $('shareName').value = share.name; $('shareSub').value = share.subtitle; $('shareCost').checked = share.showCost;
  $('shareSecs').innerHTML = CARD_SECTIONS.map(([id, lb]) => '<label class="chk"><input type="checkbox" data-sec="' + id + '"' + (share.sections[id] ? ' checked' : '') + '> ' + lb + '</label>').join('');
  $('shareSecs').querySelectorAll('input').forEach((i) => i.onchange = () => { share.sections[i.dataset.sec] = i.checked; saveShare(); renderShare(); });
}
function openShare() {
  shareData = cardData(); previewDraft = null; cardDraft = null;
  if (!allCardThemes().some((t) => t.id === share.theme)) share.theme = 'midnight';
  syncShareInputs();
  $('shareModal').hidden = false; document.body.style.overflow = 'hidden';
  if ($('cardEditor').open) renderCardEditor();
  renderShare();
}
function closeShare() { $('shareModal').hidden = true; document.body.style.overflow = ''; previewDraft = null; }
$('shareBtn').onclick = openShare;
$('shareClose').onclick = closeShare;
$('shareModal').onclick = (e) => { if (e.target.id === 'shareModal') closeShare(); };
addEventListener('keydown', (e) => { if (e.key !== 'Escape') return; if (!$('shareModal').hidden) closeShare(); else if (!$('themeModal').hidden) $('themeClose').onclick(); });
$('shareName').oninput = (e) => { share.name = e.target.value; saveShare(); clearTimeout(shareTimer); shareTimer = setTimeout(renderShare, 150); };
$('shareSub').oninput = (e) => { share.subtitle = e.target.value; saveShare(); clearTimeout(shareTimer); shareTimer = setTimeout(renderShare, 150); };
$('shareCost').onchange = (e) => { share.showCost = e.target.checked; saveShare(); renderShare(); };
function fileBase() { return 'token-card-' + (share.name || D.user || 'me').replace(/[\\/:*?"<>|\s]+/g, '_') + '-' + dkey(new Date()); }
$('shareDownload').onclick = async () => { const t = previewDraft || findCard(share.theme); await download(drawCard(t, shareData), fileBase() + '-' + (t.id || 'custom') + '.png'); toast('已下载 PNG'); };
$('shareAll').onclick = async () => {
  const cards = allCardThemes().map((t) => drawCard(t, shareData)); const gap = 40;
  const out = document.createElement('canvas'); out.width = cards.reduce((a, c) => a + c.width, 0) + gap * (cards.length + 1); out.height = Math.max(...cards.map((c) => c.height)) + gap * 2;
  const ctx = out.getContext('2d'); ctx.fillStyle = '#18181b'; ctx.fillRect(0, 0, out.width, out.height);
  let x = gap; for (const c of cards) { ctx.drawImage(c, x, gap); x += c.width + gap; }
  await download(out, fileBase() + '-all.png'); toast('已导出全部 ' + cards.length + ' 个主题（拼成一张长图）');
};
$('shareCopy').onclick = async () => {
  try {
    const blob = await new Promise((r) => drawCard(previewDraft || findCard(share.theme), shareData).toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('已复制到剪贴板');
  } catch (e) { toast('当前浏览器不支持复制图片，请用下载'); }
};

['shareDownload', 'shareCopy', 'shareAll', 'exportBtn'].forEach((id) => withBusy($(id)));

/*__INSIGHTS_JS__*/
// ---------- 评分与建议
const SESS_META = S.map((s) => ({ tool: s.tool, title: s.title, start: s.start, end: s.end, proj: D.projects[s.proj] || '', ...((D.sessionMeta || {})[s.tool+'\0'+s.id] || {}) }));
function spanDaysOf() { return state.range === '24h' ? 1 : state.range === 'all' ? 0 : { '7d': 7, '30d': 30, '90d': 90 }[state.range]; }
const REPORT = D.report && typeof D.report === 'object' ? D.report : null;
const LV_NUM = { '优先': 3, '推荐': 2, '可选': 1 };
function tierNum(t) { return typeof t === 'number' ? Math.max(0, Math.min(4, t)) : ({ '待点亮': 0, '未解锁': 0, '铜': 1, '银': 2, '金': 3, '炫彩': 4 })[t] || 0; }
/** 把 Agent 报告整理成与规则引擎相同的结构；徽章以脚本算出的指标为底，Agent 可调整档位、写评语、颁发专属徽章 */
/*__REPORT_RESOLVER__*/
const normalizeReport = resolveReport;
state.insMode = REPORT ? 'agent' : 'rules';
function normRole(r) { r = String(r || ''); return /非|non/i.test(r) ? 'nontech' : /技术|tech|dev|工程/i.test(r) ? 'tech' : 'auto'; }
state.role = ['tech', 'nontech', 'auto'].includes(store.get('role')) ? store.get('role') : normRole(D.role);
const REPORT_ROLE = REPORT && REPORT.role ? normRole(REPORT.role) : 'auto';
// 语气开关：只切换展示，不改报告；--tone 指定时优先，其次是上次的选择，最后是报告自带的 tone
const TONES = ['neutral', 'roast'];
state.tone = TONES.includes(D.toneDefault) ? D.toneDefault : TONES.includes(store.get('tone')) ? store.get('tone') : (REPORT && REPORT.tone === 'roast' ? 'roast' : 'neutral');
function hasRoast(ins) { return !!(ins && ins.roast && typeof ins.roast.headline === 'string' && ins.roast.headline); }
function toneSeg(ins) {
  if (!hasRoast(ins)) return '';
  return '<div class="seg tone-seg" title="只切换展示，不修改报告与评分"><span>语气</span><button data-tone="neutral"' + (state.tone !== 'roast' ? ' class="on"' : '') + '>中性</button><button data-tone="roast"' + (state.tone === 'roast' ? ' class="on"' : '') + '>锐评</button></div>';
}
function evidenceLine(list) { return (Array.isArray(list) ? list : []).filter((e) => e && e.path).map((e) => e.path + ' ' + (e.value != null && typeof e.value === 'object' ? JSON.stringify(e.value) : String(e.value == null ? '' : e.value))).join('；'); }
/** 锐评横幅与清单；关闭语气或没有锐评时返回空串，中性内容不受影响 */
function roastBlocks(ins, on) {
  if (!on || !hasRoast(ins)) return { banner: '', list: '' };
  const R0 = ins.roast, tags = (Array.isArray(R0.tags) ? R0.tags : []).slice(0, 5), hev = evidenceLine(R0.headlineEvidence);
  const banner = '<div class="roast-banner"><div class="rb-top"><span class="rb-kicker">🔥 锐评' + (R0.tier ? ' · ' + esc(R0.tier) : '') + '</span>' + tags.map((t) => '<span class="pill">' + esc(t) + '</span>').join('') + '</div>' +
    '<div class="rb-head">' + esc(R0.headline) + '</div>' + (hev ? '<div class="rb-ev">依据：' + esc(hev) + '</div>' : '') + '</div>';
  const item = (x, icon) => { const ev = evidenceLine(x && x.evidence); return '<div class="ins-item roast-item"><span class="ins-icon">' + icon + '</span><div><div class="ins-title">' + esc(x && x.text) + (x && x.category ? '<em>' + esc(x.category) + '</em>' : '') + '</div>' +
    (ev ? '<div class="rb-ev">依据：' + esc(ev) + '</div>' : '') + (x && x.advice ? '<div class="ins-advice">台阶：' + esc(x.advice) + '</div>' : '') + '</div></div>'; };
  const list = '<div class="card-head sm"><div><h2>锐评清单</h2><div class="sub">每条都绑定 facts.json 里的数据；吐槽的是使用习惯，不是人，也不改变评分</div></div></div><div class="ins-list">' +
    (R0.roasts || []).map((x) => item(x, '🔥')).join('') + (Array.isArray(R0.praise) ? R0.praise.map((x) => item(x, '✓')).join('') : '') + '</div>' +
    (R0.closing ? '<p class="ax-style">' + esc(R0.closing) + '</p>' : '');
  return { banner, list };
}
function effectiveRole() { return state.insMode === 'agent' && REPORT_ROLE !== 'auto' ? REPORT_ROLE : state.role; }
function roleSeg() {
  const eng = engineInsights();
  if (state.insMode === 'agent' && REPORT_ROLE !== 'auto') return '<span class="hint">岗位：<b>' + (REPORT_ROLE === 'tech' ? '技术岗位' : '非技术岗位') + '</b>（Agent 判定）</span>';
  const auto = eng.roleAuto === 'tech' ? '技术' : '非技术';
  return '<div class="seg" title="涉及项目代码（改过代码文件或运行过开发命令）的会话至少 3 个、且占 5% 以上即为技术岗位；技术岗位侧重命令、测试与 git，非技术岗位侧重工具生态、使用节奏与模型搭配"><button data-r="auto"' + (state.role === 'auto' ? ' class="on"' : '') + '>自动（' + auto + '）</button><button data-r="tech"' + (state.role === 'tech' ? ' class="on"' : '') + '>技术岗</button><button data-r="nontech"' + (state.role === 'nontech' ? ' class="on"' : '') + '>非技术岗</button></div>';
}
function bindRoleSeg(el) { el.querySelectorAll('button[data-r]').forEach((b) => b.onclick = () => { state.role = b.dataset.r; store.set('role', state.role); insCache = null; agentCache = null; render(); }); }
let agentCache = null;
function currentInsights() {
  const eng = engineInsights();
  if (REPORT) return agentCache || (agentCache = normalizeReport(REPORT, D.reportBase || fullEngineInsights()));
  return eng;
}
function renderInsBar(id) {
  const el = $(id); if (!el) return;
  const RS = D.reportStatus || {};
  const bad = RS.state === 'invalid' || RS.state === 'stale';
  const statusTip = bad ? '<div class="tip-card warn"><b>' + (RS.state === 'stale' ? '点评对应较早的数据快照' : '报告未通过校验') + '</b>：' + esc((RS.reasons || []).join('；')) + '。可以对 Claude 说「<b>重新分析我的 AI 用量</b>」，它会更新点评；当前可用的 Agent 点评继续保留。</div>' : '';
  if (!REPORT) { el.innerHTML = roleSeg() + (RS.state === 'invalid' ? statusTip : '') + '<div class="tip-card">当前显示的是<b>内置规则估算</b>。想要更懂你的个性化点评，可以对 Claude 说「<b>帮我分析 token 用量并打分</b>」：它会按 AI 用量洞察 Skill 的评分规则读取数据、写好报告（<code>~/.token-usage/report.json</code>），重新生成看板后显示在这里。</div>'; bindRoleSeg(el); return; }
  const ri = id === 'insBar' ? currentInsights() : null, tone = toneSeg(ri);
  el.innerHTML = '<div class="hint"><span class="agent-tag">Agent 点评优先</span> 点评范围：<b>' + esc(REPORT.scope || '全部数据') + '</b> · 未提供字段由规则补齐；点评与徽章不随筛选改变。' +
    (tone ? '<br>锐评仅基于本地日志统计，吐槽的是使用习惯不是人。' : '') + '</div>' + tone + roleSeg() + statusTip;
  bindRoleSeg(el);
  el.querySelectorAll('button[data-tone]').forEach((b) => b.onclick = () => { state.tone = b.dataset.tone === 'roast' ? 'roast' : 'neutral'; store.set('tone', state.tone); renderInsights(); });
}
let insCache = null;
const CODE_EDITS = {}; (D.edits || []).forEach((e) => { CODE_EDITS[e[0]] = (CODE_EDITS[e[0]] || 0) + e[1]; });
function engineInsights() {
  if (insCache) return insCache;
  const rows = currentRows.map((r) => ({ tool: r.tool, s: r.s, proj: D.projects[r.proj] || '', model: D.models[r.model], day: r.day, h: r.h, ts: r.ts, calls: r.calls, inp: r.inp, out: r.out, cr: r.cr, cw: r.cw, reas: r.reas, tok: r.tok, cost: r.cost }));
  const calls = currentCalls.map((c) => ({ tool: c.tool, s: c.s, kind: c.kind, name: CN[c.name], via: c.via, n: c.n, err: c.err, known: c.known, ts: c.ts }));
  const cmds = currentCmds.map((x) => ({ tool: x.tool, s: x.s, name: XN[x.name], prog: x.prog, code: x.code, n: x.n, ts: x.ts }));
  return (insCache = computeInsights(rows, calls, cmds, { toolLabel: TOOL_LABEL, now: NOW, spanDays: spanDaysOf(), strict: state.strict, unpriced: D.unpriced, role: effectiveRole(), codeEdits: CODE_EDITS, sessions: SESS_META }));
}
let fullCache = null;
function fullEngineInsights() {
  if (fullCache) return fullCache;
  const rows = R.map(r => ({...r,model:D.models[r.model],proj:D.projects[r.proj]}));
  const calls = C.map(c=>({...c,name:CN[c.name]}));
  const cmds = X.map(x=>({...x,name:XN[x.name]}));
  return fullCache=computeInsights(rows,calls,cmds,{toolLabel:TOOL_LABEL,now:NOW,unpriced:D.unpriced,role:REPORT_ROLE,codeEdits:CODE_EDITS,sessions:SESS_META});
}
function scoreColor(s) { return s === null ? 'var(--dim)' : s >= 85 ? '#10b981' : s >= 70 ? 'var(--accent)' : '#f59e0b'; }
function ringSvg(score, grade, size) {
  const r = 66, c = 2 * Math.PI * r, off = c * (1 - Math.max(0, Math.min(100, score)) / 100);
  return '<svg class="ring" viewBox="0 0 160 160" width="' + size + '" height="' + size + '"><circle cx="80" cy="80" r="' + r + '" fill="none" stroke="var(--cell)" stroke-width="12"/>' +
    '<circle class="arc" style="--c:' + c.toFixed(1) + '" cx="80" cy="80" r="' + r + '" fill="none" stroke="' + scoreColor(score) + '" stroke-width="12" stroke-linecap="round" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 80 80)"/>' +
    '<text x="80" y="82" text-anchor="middle" class="ring-score">' + score + '</text><text x="80" y="112" text-anchor="middle" class="ring-grade">' + grade + ' 级</text></svg>';
}
const TIER_COLORS = { 4: 'conic-gradient(#FF5F6D,#FFC371,#47E5BC,#3FA9F5,#A66CFF,#FF5F6D)', 3: '#D4A017', 2: '#C0C7D1', 1: '#B87333', 0: 'var(--cell)' };
const TIER_NAMES = ['待点亮', '铜', '银', '金', '炫彩'];
function dts0(k) { return new Date(String(k).replace(/-/g, '/')).getTime(); }
function badgeCard(b) {
  return '<div class="bd t' + b.tier + '" data-id="' + esc(b.id || '') + '" title="' + esc(b.desc) + '"><div class="medal"><i class="ring"></i><span class="core">' + esc(b.icon) + '</span></div><div class="bd-body">' +
    '<div class="bd-name">' + esc(b.name) + '<span class="tier">' + b.tierName + '</span></div><div class="bd-val num">' + esc(b.value) + '</div><div class="bd-desc">' + esc(b.desc) + '</div>' +
    (b.custom ? '<div class="bd-next">✦ Agent 颁发的专属徽章</div>' : b.tier < 4 ? '<div class="bd-bar"><i style="width:' + Math.round(b.progress * 100) + '%"></i></div><div class="bd-next">' + esc(b.next) + (b.unlocked ? ' · ' + b.unlocked.slice(5) + ' 解锁' + b.tierName : '') + '</div>' : '<div class="bd-next">已达最高档 ✦' + (b.unlocked ? ' · ' + b.unlocked.slice(5) + ' 解锁' : '') + '</div>') + '</div></div>';
}
const SERIES_ORDER = ['专属', '规模', '坚持', '精通', '生态', '效率', '探索', '其他', '技术选修', '趣味'];
const SERIES_DESC = { '专属': 'Agent 根据你的特点颁发', '规模': '投入与产出的体量', '坚持': '日积月累的节奏', '精通': '命令、测试与 git 的熟练度', '生态': '工具、模型、Skill 与 MCP 的广度',
  '效率': '缓存与模型搭配', '探索': '项目与深度协作', '其他': '', '技术选修': '命令、测试与 git 类徽章，非技术岗位当作选修，点亮了同样计入等级', '趣味': '只看习惯，不计入评分' };
function renderLevel(ins) {
  const L = ins.level; if (!L) { $('lvCard').innerHTML = ''; return; }
  $('lvCard').innerHTML = '<div class="lv-top"><div class="lv-num">' + L.level + '<small>Lv</small></div><div><div class="lv-rank">' + esc(L.rank) + '</div><div class="lv-xp num">' + fmt(L.xp) + ' XP · 距 Lv.' + (L.level + 1) + ' 还差 ' + fmt(L.next - L.xp) + ' XP</div></div></div>' +
    '<div class="lv-bar"><i style="width:' + Math.round(L.progress * 100) + '%"></i></div><div class="lv-foot num"><span>Lv.' + L.level + ' · ' + fmt(L.cur) + '</span><span>Lv.' + (L.level + 1) + ' · ' + fmt(L.next) + '</span></div>' +
    '<div class="lv-rule">成就只统计近 6 个月（' + esc((ins.badgeWindow && ins.badgeWindow.from) || '') + ' 起，滚动计算）的数据；档位是本工具设定的成就门槛，不代表人群排名；铜 10 · 银 25 · 金 50 · 炫彩 100 XP；称号依次为见习生、学徒、工匠、专家、大师、宗师、传奇</div>';
  const ch = ins.challenges || [];
  $('chSub').textContent = '自 ' + (ins.weekStart || '').slice(5) + '（周一）起 · 已完成 ' + ch.filter((c) => c.done).length + ' / ' + ch.length;
  $('challenges').innerHTML = ch.map((c) => '<div class="ch' + (c.done ? ' done' : '') + '"><span class="ic">' + c.icon + '</span><span class="nm">' + esc(c.name) + '</span><span class="vl num">' + esc(c.value) + '</span><span class="bar"><i style="width:' + Math.round(c.progress * 100) + '%"></i></span></div>').join('');
}
function renderBadges() {
  renderInsBar('insBar2');
  const ins = currentInsights(), bs = ins.badgeSummary, list = ins.badges.slice().sort((a, b) => b.tier - a.tier || b.progress - a.progress);
  renderLevel(ins);
  const recent = list.filter((b) => b.unlocked && dts0(b.unlocked) >= TODAY - 30 * DAY).sort((a, b) => b.unlocked.localeCompare(a.unlocked));
  $('badgeRecent').innerHTML = recent.length ? '<span class="lbl">最近 30 天解锁</span>' + recent.slice(0, 8).map((b) => '<span class="pill">' + esc(b.icon + ' ' + b.name + ' · ' + b.tierName + ' · ' + b.unlocked.slice(5)) + '</span>').join('') : '';
  const groups = new Map(); list.forEach((b) => { const k = b.custom ? '专属' : b.series || '其他'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(b); });
  $('badgeSeries').innerHTML = SERIES_ORDER.filter((k) => groups.has(k)).map((k) => { const g = groups.get(k), gold = g.filter((b) => b.tier >= 3).length;
    return '<div class="series-head"><h4>' + k + '系列</h4><span>' + esc(SERIES_DESC[k] || '') + (k === '趣味' || k === '专属' ? '' : ' · 金及以上 ' + gold + ' / ' + g.length) + '</span></div><div class="badges">' + g.map(badgeCard).join('') + '</div>'; }).join('');
  $('badgeSum').innerHTML = [4, 3, 2, 1, 0].map((t) => '<span class="tchip"><i style="background:' + TIER_COLORS[t] + '"></i>' + TIER_NAMES[t] + ' <b>' + bs[t] + '</b></span>').join('');
  const soon = list.filter((b) => b.tier < 4 && b.progress >= 0.8 && !b.fun && !b.custom);
  $('badgeSoon').innerHTML = soon.length ? '<span class="lbl">即将升级</span>' + soon.map((b) => '<span class="pill">' + esc(b.icon + ' ' + b.name + ' → ' + TIER_NAMES[b.tier + 1]) + '</span>').join('') : '';

}
const LEVEL = { 3: ['优先', 'var(--accent)'], 2: ['推荐', '#10b981'], 1: ['可选', 'var(--dim)'] };
function promptBox(t) { return t ? '<div class="ax-prompt"><code>' + esc(t) + '</code><button class="btn btn-sm" data-copy="' + esc(t) + '">复制</button></div>' : ''; }
function renderAgentExtra(ins) {
  const x = ins.extra || {}, card = (title, sub, body) => body ? '<div class="card"><div class="card-head sm"><div><h2>' + title + '</h2><div class="sub">' + sub + '</div></div></div>' + body + '</div>' : '';
  const list = (arr, f) => (arr && arr.length ? arr.map(f).join('') : '');
  const a = card('工作领域', 'Agent 根据会话标题与统计样本归纳；不代表完整对话分析', list(x.workAreas, (w) => '<div class="ax-item"><b>' + esc(w.name) + (w.sessions ? ' <small style="color:var(--dim);font-weight:400">· ' + esc(String(w.sessions)) + ' 个会话</small>' : '') + '</b><p>' + esc(w.desc || '') + '</p></div>'))
    + card('协作风格', '你和 AI 一起工作的方式', x.interactionStyle ? '<p class="ax-style">' + esc(x.interactionStyle) + '</p>' : '');
  const b = card('做得好的地方', '值得继续保持的工作流', list(x.whatWorks, (w) => '<div class="ax-item"><b>' + esc(w.title) + '</b><p>' + esc(w.desc || '') + '</p></div>'))
    + card('进阶玩法', '还没怎么用过、值得试试的方向', list(x.horizon, (w) => '<div class="ax-item"><b>' + esc(w.title) + '</b><p>' + esc(w.desc || '') + '</p>' + promptBox(w.prompt) + '</div>'));
  const c = card('可以写进项目说明的规则', '复制到 AGENTS.md / CLAUDE.md，Agent 在新会话里就能直接遵循', list(x.projectRules, (w) => '<div class="ax-item"><b>' + esc(w.rule) + '</b>' + (w.why ? '<p>' + esc(w.why) + '</p>' : '') + promptBox(w.rule) + '</div>'))
    + card('趣味时刻', '这段时间里值得一提的小插曲', x.funMoment ? '<p class="ax-style">' + esc(x.funMoment) + '</p>' : '');
  const html = [a, b, c].filter(Boolean).map((g) => '<section class="ax-grid">' + g + '</section>').join('');
  $('agentExtra').innerHTML = html;
  $('agentExtra').querySelectorAll('button[data-copy]').forEach((btn) => btn.onclick = async () => { if (await copyText(btn.dataset.copy)) { flashDone(btn); toast('已复制，可以粘贴到 AGENTS.md 或对话里'); } else toast('复制失败，请手动选中文本'); });
}
function renderFluency(ins) {
  const fl = ins.fluency || [];
  $('fluencyCard').innerHTML = fl.length ? '<div class="card-head sm"><div><h2>AI 协作素养</h2><div class="sub">参考 Anthropic AI Fluency 4D 框架：委派、描述、判断、尽责' + (ins.agent && ins.fluencyByAgent ? ' · Agent 评估' : ' · 规则粗估，让 Agent 分析会更准') + '</div></div></div><div class="flu">' +
    fl.map((d) => '<div><div class="fh"><span>' + esc(d.name) + '</span><b style="color:' + scoreColor(d.score) + '">' + (d.score == null ? '–' : d.score) + '</b></div><div class="dim-bar"><i style="width:' + (d.score || 0) + '%;background:' + scoreColor(d.score) + '"></i></div><div class="fs">' + esc(d.signal || d.comment || '') + '</div><div class="fd">' + esc(d.desc || '') + '</div></div>').join('') + '</div>' : '';
  $('fluencyCard').hidden = !fl.length;
}
function renderRules(ins) {
  const w = {}; (ins.dims || []).forEach((d) => { w[d.name] = d.weight; });
  const role = ins.roleName || '技术岗位';
  $('rulesBody').innerHTML = '<p>当前按<b>' + esc(role) + '</b>计算。总分 = 各维度得分按权重加权平均 − 成长空间（每条「优先」建议计 3 分、「推荐」计 1 分，同一原因只计一次，最多 15 分）；样本太少的维度不计入总分。等级：S ≥ 90 登峰造极，A ≥ 80 炉火纯青，B ≥ 70 得心应手，C ≥ 60 渐入佳境，其余为 D 潜力无限。</p><ul>' +
    (ins.dims || []).map((d) => '<li><b>' + esc(d.name) + (d.weight ? ' ' + d.weight + '%' : '') + '</b>：' + esc(d.desc || '') + '</li>').join('') + '</ul>' +
    '<p>技术岗位侧重命令、测试与 git（命令稳定性 25%）；非技术岗位侧重工具生态（25%）、使用节奏（20%）与模型搭配（15%），命令稳定性只占 5%，工程类建议自动降一级。</p>' +
    '<p>规则估算只看统计数据，不读对话内容；让 Agent 按 AI 用量洞察 Skill 分析后，会补充工作领域、协作风格、进阶玩法和可以写进项目说明的规则。所有数字均为大概统计，具体以实际为准。</p>';
}
function renderInsights() {
  renderInsBar('insBar');
  const ins = currentInsights(), f = ins.facts, rb = roastBlocks(ins, state.tone === 'roast');
  $('roastList').innerHTML = rb.list; $('roastList').hidden = !rb.list;
  $('scoreCard').innerHTML = rb.banner + '<div class="score-wrap">' + ringSvg(ins.score, ins.grade, 170) +
    '<div class="score-info"><div class="kicker">' + (ins.agent ? '✦ Agent 点评 · ' + esc(REPORT.scope || '全部数据') : '规则估算 · ' + esc(RANGE_LABEL[state.range]) + (state.tools.size === presentTools.length ? '' : ' · ' + [...state.tools].map((t) => TOOL_LABEL[t]).join(' / '))) + '</div>' +
    '<h2>' + esc(ins.title) + '</h2><p>' + esc(ins.summary) + '</p><div class="tags">' + ins.tags.map((t) => '<span class="pill">' + esc(t) + '</span>').join('') + '</div>' +
    '<div class="facts num"><span>Token <b>' + fmt(f.tok) + '</b></span><span>费用 <b>' + usd(f.cost) + '</b></span><span>会话 <b>' + fmt(f.sessions) + '</b></span><span>活跃 <b>' + f.activeDays + ' 天</b></span><span>命令 <b>' + fmt(f.cmdN) + ' 次</b></span></div></div></div>';
  $('dims').innerHTML = ins.dims.map((d) => '<div class="card dim"><div class="dim-head"><span>' + esc(d.name) + (d.weight ? '<small>权重 ' + d.weight + '%</small>' : '') + '</span><b style="color:' + scoreColor(d.score) + '">' + (d.score === null ? '–' : d.score) + '</b></div>' +
    '<div class="dim-bar"><i style="width:' + (d.score || 0) + '%;background:' + scoreColor(d.score) + '"></i></div><div class="dim-val num">' + esc(d.value) + '</div><div class="dim-desc">' + esc(d.desc) + (d.score === null ? '（样本不足，不计入总分）' : '') + '</div></div>').join('');
  $('insNotes').innerHTML = (ins.notes || []).map((n) => '注：' + esc(n)).join('<br>');
  $('highlights').innerHTML = ins.highlights.length ? ins.highlights.map((h) => '<div class="ins-item"><span class="ins-icon">' + esc(h.icon) + '</span><div>' + esc(h.text) + '</div></div>').join('') : '<div class="empty">暂无数据</div>';
  renderFluency(ins); renderRules(engineInsights()); renderAgentExtra(ins);
  $('issues').innerHTML = ins.issues.length ? ins.issues.map((it) => '<div class="ins-item"><span class="lvl" style="--lc:' + LEVEL[it.level][1] + '">' + LEVEL[it.level][0] + '</span><div><div class="ins-title">' + esc(it.title) + '<em>' + esc(it.cat) + '</em></div>' +
    (it.detail ? '<div class="ins-detail">' + esc(it.detail) + '</div>' : '') + '<div class="ins-advice">试试：' + esc(it.advice) + '</div></div></div>').join('')
    : '<div class="ins-item"><span class="ins-icon">✓</span><div>各方面都很出色，继续保持！</div></div>';
}

// ---------- 主渲染与页签
const TABS = ['overview', 'models', 'calls', 'cmds', 'sessions', 'badges', 'insights'];
let currentRows = [], currentCalls = [], currentCmds = [];
function setTab(t) {
  if (!TABS.includes(t)) t = 'overview';
  state.tab = t; store.set('tab', t);
  try { history.replaceState(null, '', '#' + t); } catch (e) { /* file:// 下个别浏览器不允许 */ }
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('.tab-panel').forEach((p) => { p.hidden = p.dataset.panel !== t; });
  render();
  moveIndicator();
  if (animNext) { animNext = false; playEnter(document.querySelector('.tab-panel[data-panel="' + t + '"]')); }
  if (t === 'overview') requestAnimationFrame(() => { const hw = $('heatWrap'); hw.scrollLeft = hw.scrollWidth; });
}
$('tabs').onclick = (e) => { const b = e.target.closest('button[data-tab]'); if (b && b.dataset.tab !== state.tab) jumpTo(b.dataset.tab); };

// ================= 动效与跳转 =================
const REDUCE = (() => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } })();
let animNext = true;  // 仅在切换页签 / 首次打开时播放入场动效，窗口缩放等重绘不重复播放
function moveIndicator() {
  const nav = $('tabs'), on = nav.querySelector('button.on'); if (!on) return;
  let ind = nav.querySelector('.ind'); if (!ind) { ind = document.createElement('span'); ind.className = 'ind'; nav.appendChild(ind); nav.classList.add('has-ind'); }
  ind.style.left = on.offsetLeft + 'px'; ind.style.width = on.offsetWidth + 'px';
  if (on.scrollIntoView && nav.scrollWidth > nav.clientWidth) on.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: REDUCE ? 'auto' : 'smooth' });
}
function countUp(el) {
  if (el.children.length) return;
  const txt = el.textContent, m = /^([^\d-]*)(-?[\d,]*\.?\d+)(.*)$/.exec(txt);
  if (!m || REDUCE) return;
  const target = parseFloat(m[2].replace(/,/g, '')), dec = (m[2].split('.')[1] || '').length, comma = m[2].includes(',');
  if (!isFinite(target) || target === 0) return;
  const t0 = performance.now(), dur = 900;
  const fmtN = (v) => { let s = v.toFixed(dec); if (comma) { const p = s.split('.'); p[0] = p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ','); s = p.join('.'); } return s; };
  el.classList.add('num-roll');
  const step = (now) => { const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = m[1] + fmtN(target * e) + m[3]; if (k < 1) requestAnimationFrame(step); else el.textContent = txt; };
  requestAnimationFrame(step);
}
function playEnter(panel) {
  if (!panel || REDUCE) return;
  [...panel.children].forEach((c, i) => c.style.setProperty('--i', Math.min(i, 8)));
  panel.querySelectorAll('.badges').forEach((g) => [...g.children].forEach((c, j) => c.style.setProperty('--j', Math.min(j, 16))));
  panel.querySelectorAll('.flu, .dims').forEach((g) => [...g.children].forEach((c, j) => c.style.setProperty('--j', j)));
  panel.classList.remove('enter'); void panel.offsetWidth; panel.classList.add('enter');
  clearTimeout(panel._enterT); panel._enterT = setTimeout(() => panel.classList.remove('enter'), 1800);
  panel.querySelectorAll('#kTok, #kCost, .mini .v, .stats5 .v, .dim-head b, .flu .fh b, .lv-xp').forEach(countUp);
}
/** 可点击跳转的内容：卡片整体（jump-block）或行内条目（jump-inline） */
const JUMP_BADGE = { token_whale: ['overview', 'heatBox'], output_master: ['overview', 'heatBox'], deep_thinker: ['models', 'modelTbl'], peak_day: ['overview', 'heatBox'],
  active_days: ['overview', 'heatBox'], daily_streak: ['overview', 'heatBox'], week_regular: ['overview', 'heatBox'], night_owl: ['sessions', 'hours'], early_bird: ['sessions', 'hours'], weekend_warrior: ['overview', 'heatBox'],
  cache_master: ['models', 'toolTbl'], frugal_mix: ['models', 'modelTbl'], model_sommelier: ['models', 'modelTbl'], model_taster: ['models', 'modelTbl'],
  tool_hopper: ['models', 'toolTbl'], multi_tool_day: ['models', 'toolTbl'], skill_collector: ['calls', 'callRank'], mcp_conductor: ['calls', 'callRank'], mcp_explorer: ['calls', 'callRank'], hive_mind: ['calls', 'callRank'],
  terminal_ninja: ['cmds', 'cmdRank'], steady_hand: ['cmds', 'cmdStats'], commit_crafter: ['cmds', 'cmdRank'], git_master: ['cmds', 'cmdRank'], test_runner: ['cmds', 'cmdRank'], green_build: ['cmds', 'cmdStats'], polyglot: ['cmds', 'cmdRank'],
  session_collector: ['sessions', 'sessTbl'], deep_session: ['sessions', 'sessTbl'], marathon: ['sessions', 'sessTbl'], deep_diver: ['sessions', 'projBars'], project_explorer: ['sessions', 'projBars'] };
const JUMP_DIM = { '命令稳定性': ['cmds', 'cmdStats'], '工具调用健康度': ['calls', 'callStats'], '缓存效率': ['models', 'toolTbl'], '使用节奏': ['overview', 'heatBox'], '模型成本效率': ['models', 'modelTbl'], '工具生态': ['calls', 'callRank'] };
const JUMP_CAT = { '命令': ['cmds', 'cmdRank'], '环境': ['cmds', 'cmdCodes'], '工具': ['calls', 'callRank'], '成本': ['models', 'modelTbl'], '作息': ['sessions', 'hours'], '协作': ['sessions', 'sessTbl'], '自动化': ['sessions', 'sessTbl'], '数据': ['models', 'modelTbl'] };
function markJump(el, tab, target, kind) { if (!el || !tab) return; el.dataset.jump = tab; if (target) el.dataset.target = target; el.classList.add(kind || 'jump-block'); if (!el.hasAttribute('tabindex')) el.tabIndex = 0; el.setAttribute('role', 'link'); }
function decorateJumps() {
  const t = state.tab;
  if (t === 'overview') {
    const tiles = [['models', 'modelTbl'], ['sessions', 'sessTbl'], ['models', 'modelTbl'], ['models', 'toolTbl'], ['models', 'toolTbl'], ['models', 'toolTbl']];
    [...$('mini').children].forEach((d, i) => tiles[i] && markJump(d, tiles[i][0], tiles[i][1]));
    markJump($('kTok').closest('.card'), 'models', 'toolTbl'); markJump($('kCost').closest('.card'), 'models', 'modelTbl');
    $('lgTool').querySelectorAll('span').forEach((s) => markJump(s, 'models', 'toolTbl', 'jump-inline'));
    $('lgModel').querySelectorAll('span').forEach((s) => markJump(s, 'models', 'modelTbl', 'jump-inline'));
    $('lgProj').querySelectorAll('span').forEach((s) => markJump(s, 'sessions', 'projBars', 'jump-inline'));
  } else if (t === 'insights') {
    $('dims').querySelectorAll('.dim').forEach((d) => { const n = (d.querySelector('.dim-head span') || {}).firstChild; const j = n && JUMP_DIM[n.textContent.trim()]; if (j) markJump(d, j[0], j[1]); });
    $('issues').querySelectorAll('.ins-item').forEach((d) => { const c = d.querySelector('.ins-title em'); const j = c && JUMP_CAT[c.textContent.trim()]; if (j) markJump(d, j[0], j[1], 'jump-inline'); });
  } else if (t === 'badges') {
    document.querySelectorAll('#badgeSeries .bd[data-id]').forEach((d) => { const j = JUMP_BADGE[d.dataset.id]; if (j) markJump(d, j[0], j[1]); });
  }
}
function ripple(el, e) {
  if (REDUCE || !el.classList.contains('jump-block')) return;
  const r = el.getBoundingClientRect(), d = Math.max(r.width, r.height) * 2.2, s = document.createElement('span');
  s.className = 'ripple'; s.style.setProperty('--d', d + 'px'); s.style.left = (e.clientX - r.left) + 'px'; s.style.top = (e.clientY - r.top) + 'px';
  el.appendChild(s); setTimeout(() => s.remove(), 650);
}
function focusTarget(id) {
  const el = id && $(id); if (!el) return;
  const card = el.closest('.card') || el;
  card.scrollIntoView({ behavior: REDUCE ? 'auto' : 'smooth', block: 'center' });
  card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1700);
}
function jumpTo(tab, target) {
  const from = TABS.indexOf(state.tab), to = TABS.indexOf(tab);
  document.documentElement.style.setProperty('--vt-dir', to >= from ? 1 : -1);
  const go = () => { animNext = true; setTab(tab); };
  if (document.startViewTransition && !REDUCE && tab !== state.tab) {
    let vt; try { vt = document.startViewTransition(go); } catch (e) { go(); setTimeout(() => focusTarget(target), 80); return; }
    // 过渡被打断（页面隐藏、连续点击）时静默降级，不影响跳转本身
    [vt.ready, vt.updateCallbackDone].forEach((p) => p && p.catch(() => {}));
    (vt.finished || Promise.resolve()).then(() => focusTarget(target), () => focusTarget(target));
  } else { if (tab !== state.tab) go(); setTimeout(() => focusTarget(target), tab !== state.tab ? 80 : 0); }
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-jump]');
  if (!el) return;
  const ctl = e.target.closest('button, a, input, select, summary, [data-copy]');
  if (ctl && el.contains(ctl)) return;  // 卡片里的按钮、链接照常工作
  ripple(el, e);
  const tab = el.dataset.jump, target = el.dataset.target;
  setTimeout(() => jumpTo(tab, target), REDUCE ? 0 : 140);
});
document.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset && e.target.dataset.jump) { e.preventDefault(); jumpTo(e.target.dataset.jump, e.target.dataset.target); } });
addEventListener('resize', () => requestAnimationFrame(moveIndicator));
function renderTabCounts() {
  const cnt = {
    insights: (() => { try { return currentInsights().score + ' 分'; } catch (e) { return ''; } })(),
    badges: (() => { try { const bs = currentInsights().badgeSummary; const L = currentInsights().level; return (L ? 'Lv.' + L.level + ' · ' : '') + (bs[4] ? bs[4] + ' 炫彩 · ' : '') + bs[3] + ' 金'; } catch (e) { return ''; } })(),
    models: new Set(currentRows.map((r) => r.model)).size + ' 个模型',
    calls: fmt(currentCalls.reduce((a, c) => a + (c.kind ? c.n : 0), 0)),
    cmds: (() => { const n = sum(currentCmds, 'n'), bad = currentCmds.reduce((a, x) => a + (isFail(x) ? x.n : 0), 0); return n ? pctStr(pct(n - bad, n)) + ' 成功' : ''; })(),
    sessions: fmt(new Set(currentRows.map((r) => r.s)).size) + ' 个会话',
  };
  document.querySelectorAll('#tabs button').forEach((b) => {
    const base0 = b.dataset.label || (b.dataset.label = b.textContent);
    b.innerHTML = esc(base0) + (cnt[b.dataset.tab] ? '<span class="cnt">' + cnt[b.dataset.tab] + '</span>' : '');
  });
}
function render() {
  const b = baseRows(); const rs = rangeStart(state.range);
  currentRows = b.filter((r) => r.ts >= rs);
  insCache = null; agentCache = null;
  currentCalls = C.filter((c) => state.tools.has(c.tool) && (state.proj < 0 || c.proj === state.proj) && c.ts >= rs);
  currentCmds = X.filter((x) => state.tools.has(x.tool) && (state.proj < 0 || x.proj === state.proj) && x.ts >= rs);
  renderFilters(); renderTabCounts();
  const t = state.tab;
  if (t === 'overview') { renderKpi(currentRows); renderHeat(b); renderDay(b); renderShares(currentRows); renderStats(currentRows); }
  else if (t === 'insights') renderInsights();
  else if (t === 'badges') renderBadges();
  else if (t === 'models') { renderToolTable(); renderTrend(currentRows); renderModels(currentRows); }
  else if (t === 'calls') renderCalls(currentCalls);
  else if (t === 'cmds') renderCmds(currentCmds);
  else renderProjects(currentRows), renderHours(currentRows), renderSessions(currentRows);
  decorateJumps(); syncPressed();
}
if (!R.length) {
  document.querySelector('.wrap').insertAdjacentHTML('afterbegin', '<div class="card empty" style="margin-bottom:20px">没有扫描到任何用量记录。请确认已使用过 Claude Code / Codex / opencode / ZCode / pi / omp，或用 --path 指定数据目录。</div>');
}
renderFoot();
setTab((location.hash || '').slice(1) || store.get('tab') || 'overview');
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(render, 120); });
})();
</script>
</body>
</html>
`;

export { queryDb, collectKimi, Collector, Pricing, buildPayload, collectCodex, collectCodexParallel, collectClaudeLike, skillReads, loadPayloads, buildMarkdown, checkReport, insightsFromPayload, buildFacts, DASHBOARD_HTML, INSIGHTS_JS, parseArgs };
if (!isMainThread && workerData?.tokenUsageWorker === 'codex') {
  parentPort!.on('message', ({ i, f }: { i: number; f: string }) => {
    try { parentPort!.postMessage({ i, r: scanCodexFile(f) }); } catch (e) { parentPort!.postMessage({ i, error: String((e as Error)?.stack || e) }); }
  });
} else if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main().catch((e) => { process.stderr.write(String(e?.stack || e) + '\n'); process.exit(1); });
