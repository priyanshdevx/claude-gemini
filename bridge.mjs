#!/usr/bin/env node
// claude-gemini bridge
//
// A local HTTP server that Claude Code talks to instead of api.anthropic.com.
//   - Requests for a Gemini model (model name starts with "gemini-") are translated from
//     Anthropic's Messages API to Google's Interactions API and the answer is translated back.
//   - Every other request (Claude models, background jobs, other endpoints) is passed through
//     to api.anthropic.com byte for byte, with the user's own login token.
//   - A WebSearch request made while a Gemini model is active runs on Gemini with Google Search,
//     and the answer comes back in the format of Anthropic's server-side web_search tool.
//
// No dependencies. Node 20+. Run by ~/.local/bin/claude-gemini, which supplies:
//   GEMINI_API_KEY    Gemini API key (read from Keychain by the wrapper)
//   BRIDGE_TOKEN      random secret; requests must start with /<token>/ (keeps other local programs out)
//   BRIDGE_PORT       port to try first (default 4099); a free port is used if it is taken
//   BRIDGE_PORT_FILE  file to write the chosen port to
//   BRIDGE_SEARCH_MODEL  model that runs WebSearch while Gemini is active. Unset: the same Gemini
//                     model as the request. A gemini-* name: that Gemini model. A claude-* name:
//                     that Claude model, with Anthropic's own search.
//
// Secrets: the Gemini key and the Authorization header are never logged.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const ANTHROPIC_HOST = 'api.anthropic.com';
const HOME_DIR = process.env.CLAUDE_GEMINI_HOME || path.join(os.homedir(), '.claude-gemini');
// Gemini accepts this documented placeholder when a tool call has no real thought signature
// (for example a tool call that a Claude model made earlier in the same session).
export const DUMMY_SIGNATURE = 'skip_thought_signature_validator';
const FALLBACK_MAX_OUTPUT = 32768;

export const isGeminiModel = (m) => typeof m === 'string' && /^(models\/)?gemini-/i.test(m);
const geminiName = (m) => m.replace(/^models\//i, '');

// ---------------------------------------------------------------------------------------------
// Thought cache. Gemini refuses a follow-up request unless the "thought" steps that came before
// a tool call are sent back unchanged. Claude Code does not keep them, so the bridge stores them
// on disk, keyed by the first tool_use id of the reply, and puts them back on the next request.
// ---------------------------------------------------------------------------------------------
export class ThoughtCache {
  constructor(file, max = 20000) {
    this.file = file;
    this.max = max;
    this.map = new Map();
    if (file && fs.existsSync(file)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      for (const line of lines.slice(-max)) {
        try {
          const { id, entry } = JSON.parse(line);
          this.map.set(id, entry);
        } catch { /* skip a damaged line */ }
      }
      if (lines.length > max * 1.5) this.#rewrite();
    }
  }
  get(id) {
    return this.map.get(id);
  }
  set(id, entry) {
    this.map.set(id, entry);
    if (this.file) fs.appendFileSync(this.file, JSON.stringify({ id, entry }) + '\n', { mode: 0o600 });
  }
  #rewrite() {
    const body = [...this.map].slice(-this.max).map(([id, entry]) => JSON.stringify({ id, entry })).join('\n') + '\n';
    fs.writeFileSync(this.file, body, { mode: 0o600 });
  }
}

// ---------------------------------------------------------------------------------------------
// Request: Anthropic Messages -> Gemini Interactions
// ---------------------------------------------------------------------------------------------
function systemText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  return system.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n\n');
}

function toolChoice(tc) {
  if (!tc || tc.type === 'auto') return undefined;
  if (tc.type === 'any') return 'any';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'tool' && tc.name) return { allowed_tools: { mode: 'any', tools: [tc.name] } };
  return undefined;
}

function contentBlock(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.type === 'text') return b.text ? { type: 'text', text: b.text } : null;
  if (b.type === 'image' && b.source) {
    if (b.source.type === 'base64') return { type: 'image', mime_type: b.source.media_type, data: b.source.data };
    if (b.source.type === 'url') return { type: 'image', uri: b.source.url };
  }
  if (b.type === 'document' && b.source) {
    if (b.source.type === 'base64') return { type: 'document', mime_type: b.source.media_type, data: b.source.data };
    if (b.source.type === 'text') return { type: 'text', text: b.source.data };
    if (b.source.type === 'url') return { type: 'document', uri: b.source.url };
  }
  return null; // Claude-only block types (thinking, server tool results, ...) are dropped
}

function resultContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content || '(no output)' }];
  const out = (content || []).map(contentBlock).filter(Boolean);
  return out.length ? out : [{ type: 'text', text: '(no output)' }];
}

function assistantSteps(blocks, toolNames, cache) {
  const steps = [];
  const toolUses = blocks.filter((b) => b.type === 'tool_use');
  const cached = toolUses.length ? cache?.get(toolUses[0].id) : undefined;
  if (toolUses.length) {
    steps.push(...(cached?.thoughts?.length ? cached.thoughts : [{ type: 'thought', signature: DUMMY_SIGNATURE }]));
  }
  let text = [];
  const flush = () => {
    if (text.length) steps.push({ type: 'model_output', content: text });
    text = [];
  };
  for (const b of blocks) {
    if (b.type === 'text' && b.text) text.push({ type: 'text', text: b.text });
    else if (b.type === 'tool_use') {
      flush();
      toolNames.set(b.id, b.name);
      const step = { type: 'function_call', id: b.id, name: b.name, arguments: b.input ?? {} };
      const sig = cached?.sigs?.[b.id];
      if (sig) step.signature = sig;
      steps.push(step);
    }
  }
  flush();
  return steps;
}

function userSteps(blocks, toolNames) {
  const steps = [];
  let content = [];
  const flush = () => {
    if (content.length) steps.push({ type: 'user_input', content });
    content = [];
  };
  for (const b of blocks) {
    if (b.type === 'tool_result') {
      flush();
      const step = { type: 'function_result', call_id: b.tool_use_id, result: resultContent(b.content) };
      const name = toolNames.get(b.tool_use_id);
      if (name) step.name = name;
      if (b.is_error) step.is_error = true;
      steps.push(step);
    } else {
      const c = contentBlock(b);
      if (c) content.push(c);
    }
  }
  flush();
  return steps;
}

export function toInteraction(body, { cache, maxOutput = FALLBACK_MAX_OUTPUT } = {}) {
  const req = { model: geminiName(body.model), store: false, input: [] };
  const system = systemText(body.system);
  if (system) req.system_instruction = system;

  const gc = { max_output_tokens: Math.min(body.max_tokens || maxOutput, maxOutput) };
  if (typeof body.temperature === 'number') gc.temperature = body.temperature;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) gc.stop_sequences = body.stop_sequences;

  const tools = (body.tools || [])
    .filter((t) => !t.type || t.type === 'custom')
    .map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} },
    }));
  if (tools.length) {
    req.tools = tools;
    const tc = toolChoice(body.tool_choice);
    if (tc) gc.tool_choice = tc;
  }
  req.generation_config = gc;

  const toolNames = new Map();
  for (const m of body.messages || []) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    req.input.push(...(m.role === 'assistant' ? assistantSteps(blocks, toolNames, cache) : userSteps(blocks, toolNames)));
  }
  return req;
}

// ---------------------------------------------------------------------------------------------
// Response: Gemini Interactions -> Anthropic Messages
// ---------------------------------------------------------------------------------------------
export function usageOf(u = {}) {
  const cached = u.total_cached_tokens || 0;
  return {
    input_tokens: Math.max(0, (u.total_input_tokens || 0) - cached),
    output_tokens: (u.total_output_tokens || 0) + (u.total_thought_tokens || 0),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  };
}

function stopReason(status, hasTools) {
  if (hasTools) return 'tool_use';
  if (status === 'incomplete') return 'max_tokens';
  return 'end_turn';
}

const newMessageId = () => 'msg_gemini_' + crypto.randomBytes(12).toString('hex');

function remember(cache, toolIds, thoughts, sigs) {
  if (cache && toolIds.length && (thoughts.length || Object.keys(sigs).length)) cache.set(toolIds[0], { thoughts, sigs });
}

export function fromInteraction(inter, model, cache) {
  const content = [];
  const thoughts = [];
  const sigs = {};
  const toolIds = [];
  for (const s of inter.steps || []) {
    if (s.type === 'thought') thoughts.push(s);
    else if (s.type === 'model_output') {
      for (const c of s.content || []) if (c.type === 'text' && c.text) content.push({ type: 'text', text: c.text });
    } else if (s.type === 'function_call') {
      toolIds.push(s.id);
      if (s.signature) sigs[s.id] = s.signature;
      content.push({ type: 'tool_use', id: s.id, name: s.name, input: s.arguments || {} });
    }
  }
  remember(cache, toolIds, thoughts, sigs);
  return {
    id: newMessageId(),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason(inter.status, toolIds.length > 0),
    stop_sequence: null,
    usage: usageOf(inter.usage),
  };
}

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

// Turns Gemini stream events into Anthropic stream events, one event at a time.
export class StreamTranslator {
  constructor(model, cache) {
    this.model = model;
    this.cache = cache;
    this.next = 0; // next Anthropic content block index
    this.steps = new Map(); // Gemini step index -> state
    this.thoughts = [];
    this.sigs = {};
    this.toolIds = [];
    this.finished = false;
    this.usage = {};
  }
  start() {
    return sse('message_start', {
      message: {
        id: newMessageId(), type: 'message', role: 'assistant', model: this.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }
  handle(ev) {
    const out = [];
    switch (ev.event_type) {
      case 'step.start': {
        const st = ev.step || {};
        if (st.type === 'thought') {
          const step = { type: 'thought' };
          if (st.signature) step.signature = st.signature;
          if (st.summary) step.summary = st.summary;
          this.steps.set(ev.index, { kind: 'thought', step });
        } else if (st.type === 'model_output') {
          const idx = this.next++;
          this.steps.set(ev.index, { kind: 'text', idx });
          out.push(sse('content_block_start', { index: idx, content_block: { type: 'text', text: '' } }));
          for (const c of st.content || []) {
            if (c.type === 'text' && c.text) out.push(sse('content_block_delta', { index: idx, delta: { type: 'text_delta', text: c.text } }));
          }
        } else if (st.type === 'function_call') {
          const idx = this.next++;
          this.steps.set(ev.index, { kind: 'tool', idx, id: st.id });
          this.toolIds.push(st.id);
          if (st.signature) this.sigs[st.id] = st.signature;
          out.push(sse('content_block_start', { index: idx, content_block: { type: 'tool_use', id: st.id, name: st.name, input: {} } }));
          if (st.arguments && Object.keys(st.arguments).length) {
            out.push(sse('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(st.arguments) } }));
          }
        }
        break;
      }
      case 'step.delta': {
        const s = this.steps.get(ev.index);
        const d = ev.delta || {};
        if (!s) break;
        if (d.type === 'thought_signature') {
          if (s.kind === 'thought') s.step.signature = d.signature;
          else if (s.kind === 'tool') this.sigs[s.id] = d.signature;
        } else if (d.type === 'thought_summary' && s.kind === 'thought') {
          (s.step.summary ||= []).push(d.content);
        } else if (d.type === 'text' && s.kind === 'text' && d.text) {
          out.push(sse('content_block_delta', { index: s.idx, delta: { type: 'text_delta', text: d.text } }));
        } else if (d.type === 'arguments_delta' && s.kind === 'tool' && d.arguments) {
          out.push(sse('content_block_delta', { index: s.idx, delta: { type: 'input_json_delta', partial_json: d.arguments } }));
        }
        break;
      }
      case 'step.stop': {
        const s = this.steps.get(ev.index);
        if (!s) break;
        if (s.kind === 'thought') this.thoughts.push(s.step);
        else out.push(sse('content_block_stop', { index: s.idx }));
        break;
      }
      case 'interaction.status_update':
        if (ev.usage) this.usage = ev.usage;
        if (ev.status === 'failed') out.push(this.fail('Gemini reported the interaction as failed'));
        break;
      case 'interaction.completed': {
        const inter = ev.interaction || {};
        if (inter.status === 'failed') {
          out.push(this.fail('Gemini: ' + ((inter.errors || []).map((e) => e.message).join('; ') || 'interaction failed')));
          break;
        }
        remember(this.cache, this.toolIds, this.thoughts, this.sigs);
        out.push(sse('message_delta', {
          delta: { stop_reason: stopReason(inter.status, this.toolIds.length > 0), stop_sequence: null },
          usage: usageOf(inter.usage || this.usage),
        }));
        out.push(sse('message_stop', {}));
        this.finished = true;
        break;
      }
      case 'error':
        out.push(this.fail('Gemini: ' + (ev.error?.message || 'stream error')));
        break;
    }
    return out;
  }
  fail(message) {
    this.finished = true;
    return sse('error', { error: { type: 'api_error', message } });
  }
}

// Splits an SSE text buffer into parsed JSON events. Returns [events, rest].
export function parseSseChunk(buffer) {
  const events = [];
  const text = buffer.replace(/\r\n/g, '\n');
  const parts = text.split('\n\n');
  const rest = parts.pop();
  for (const block of parts) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      events.push(JSON.parse(data));
    } catch { /* ignore a malformed event */ }
  }
  return [events, rest];
}

// ---------------------------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------------------------
const anthropicError = (type, message) => ({ type: 'error', error: { type, message } });
const errorType = (status) =>
  ({ 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error' })[status] ||
  (status >= 500 ? 'api_error' : 'invalid_request_error');

// ---------------------------------------------------------------------------------------------
// WebSearch on Gemini. Claude Code's WebSearch tool makes one request with Anthropic's
// server-side web_search tool. The bridge runs that request on Gemini with Google Search and
// answers in Anthropic's format: a server_tool_use block with the query, a
// web_search_tool_result block with the sources, and Gemini's summary as text.
// ---------------------------------------------------------------------------------------------
export const isWebSearchTool = (t) => typeof t?.type === 'string' && t.type.startsWith('web_search');

const GROUNDING_REDIRECT = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\//;

function hostOf(u) {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function onDomain(host, domain) {
  const d = String(domain).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  return Boolean(d) && (host === d || host.endsWith('.' + d));
}

function lastUserText(body) {
  const m = [...(body.messages || [])].reverse().find((x) => x.role === 'user');
  if (!m) return '';
  const text = typeof m.content === 'string' ? m.content : (m.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ');
  return text.replace(/^Perform a web search for the query:\s*/i, '').trim();
}

export function toSearchInteraction(body, model, { maxOutput = FALLBACK_MAX_OUTPUT, today = new Date() } = {}) {
  const ws = (body.tools || []).find(isWebSearchTool) || {};
  // Only the search tool: Claude Code sends no other tools with a WebSearch request.
  const req = toInteraction({ ...body, model, tools: [] }, { maxOutput });
  req.tools = [{ type: 'google_search' }];
  // Google Search has no domain filter, so the domains go into the instructions, and the
  // sources are filtered again afterwards.
  const notes = [`Today's date is ${today.toISOString().slice(0, 10)}.`];
  if (ws.allowed_domains?.length) notes.push(`Use only sources from these domains: ${ws.allowed_domains.join(', ')}.`);
  if (ws.blocked_domains?.length) notes.push(`Never use sources from these domains: ${ws.blocked_domains.join(', ')}.`);
  req.system_instruction = [req.system_instruction, notes.join(' ')].filter(Boolean).join('\n\n');
  return req;
}

// Google gives each source as a redirect link titled with the site name. Turn the links into the
// real page addresses (HEAD requests in parallel, 3 s at most); keep the redirect link on failure.
export async function resolveSourceUrls(urls, { timeoutMs = 3000 } = {}) {
  const out = new Map();
  await Promise.all(
    [...new Set(urls)].map(async (u) => {
      out.set(u, u);
      if (!GROUNDING_REDIRECT.test(u)) return;
      try {
        const r = await fetch(u, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        const loc = r.headers.get('location');
        if (r.status >= 300 && r.status < 400 && loc && /^https?:\/\//.test(loc)) out.set(u, loc);
      } catch { /* keep the redirect link */ }
    }),
  );
  return out;
}

export async function fromSearchInteraction(inter, model, { allowed = [], blocked = [], fallbackQuery = '', resolve = resolveSourceUrls } = {}) {
  const queries = [];
  const texts = [];
  const cites = [];
  for (const s of inter.steps || []) {
    if (s.type === 'google_search_call') {
      const a = s.arguments || {};
      for (const q of [].concat(a.queries || [], a.query || [])) if (q) queries.push(q);
    } else if (s.type === 'model_output') {
      for (const c of s.content || []) {
        if (c.type !== 'text' || !c.text) continue;
        texts.push(c.text);
        for (const a of c.annotations || []) if (a.type === 'url_citation' && a.url) cites.push(a);
      }
    }
  }
  const real = cites.length ? await resolve(cites.map((a) => a.url)) : new Map();
  const seen = new Set();
  const results = [];
  for (const a of cites) {
    const url = real.get(a.url) || a.url;
    if (seen.has(url)) continue;
    seen.add(url);
    const host = GROUNDING_REDIRECT.test(url) ? String(a.title || '').toLowerCase().replace(/^www\./, '') : hostOf(url);
    if (allowed.length && !allowed.some((d) => onDomain(host, d))) continue;
    if (blocked.some((d) => onDomain(host, d))) continue;
    results.push({ type: 'web_search_result', title: a.title || host || url, url, encrypted_content: '', page_age: null });
  }
  const billed = (inter.usage?.grounding_tool_count || []).find((g) => g.type === 'google_search')?.count;
  const usage = { ...usageOf(inter.usage), server_tool_use: { web_search_requests: billed ?? queries.length } };
  const id = 'srvtoolu_gemini_' + crypto.randomBytes(12).toString('hex');
  const content = [
    { type: 'server_tool_use', id, name: 'web_search', input: { query: queries.join('; ') || fallbackQuery } },
    { type: 'web_search_tool_result', tool_use_id: id, content: results },
  ];
  const text = texts.join('');
  if (text) content.push({ type: 'text', text });
  return {
    id: newMessageId(),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: inter.status === 'incomplete' ? 'max_tokens' : 'end_turn',
    stop_sequence: null,
    usage,
  };
}

// A whole message as Anthropic stream events, without message_start (sent earlier, see below).
export function messageSseBody(msg) {
  let out = '';
  msg.content.forEach((b, index) => {
    if (b.type === 'text') {
      out += sse('content_block_start', { index, content_block: { type: 'text', text: '' } });
      out += sse('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
    } else if (b.type === 'server_tool_use' || b.type === 'tool_use') {
      out += sse('content_block_start', { index, content_block: { ...b, input: {} } });
      out += sse('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    } else {
      out += sse('content_block_start', { index, content_block: b });
    }
    out += sse('content_block_stop', { index });
  });
  out += sse('message_delta', { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage });
  out += sse('message_stop', {});
  return out;
}

async function searchOnGemini(body, res, { key, limits, model }) {
  const t0 = Date.now();
  const ws = (body.tools || []).find(isWebSearchTool) || {};
  const ireq = toSearchInteraction(body, model, { maxOutput: limits.get(geminiName(model)) || FALLBACK_MAX_OUTPUT });
  const stream = body.stream === true;
  const abort = new AbortController();
  let ping;
  res.on('close', () => {
    abort.abort();
    clearInterval(ping);
  });
  if (stream) {
    // A search takes several seconds: open the stream now and keep it alive with pings.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(sse('message_start', {
      message: { id: newMessageId(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: usageOf() },
    }));
    ping = setInterval(() => res.write(sse('ping', {})), 5000);
  }
  const fail = (status, type, message) => {
    clearInterval(ping);
    log({ route: 'search', model, status, ms: Date.now() - t0, error: message.slice(0, 300) });
    if (!stream) return sendJson(res, status, anthropicError(type, message));
    res.end(sse('error', { error: { type, message } }));
  };
  let inter;
  try {
    const up = await fetch(`${GEMINI_BASE}/interactions`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(ireq),
      signal: abort.signal,
    });
    if (!up.ok) return fail(up.status, errorType(up.status), 'Gemini search: ' + geminiErrorMessage(await up.text(), up.status));
    inter = await up.json();
  } catch (e) {
    if (abort.signal.aborted) return clearInterval(ping);
    return fail(502, 'api_error', 'bridge could not reach Gemini: ' + e.message);
  }
  if (inter.status === 'failed') {
    return fail(500, 'api_error', 'Gemini search: ' + ((inter.errors || []).map((e) => e.message).join('; ') || 'interaction failed'));
  }
  const msg = await fromSearchInteraction(inter, model, {
    allowed: ws.allowed_domains || [],
    blocked: ws.blocked_domains || [],
    fallbackQuery: lastUserText(body),
  });
  clearInterval(ping);
  const { server_tool_use, ...usage } = msg.usage;
  log({ route: 'search', model, status: 200, ms: Date.now() - t0, searches: server_tool_use.web_search_requests, sources: msg.content[1].content.length, ...usage });
  if (!stream) return sendJson(res, 200, msg);
  res.end(messageSseBody(msg));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const log = (entry) => process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'host'];

// Sends the request to api.anthropic.com unchanged and streams the answer back unchanged.
function passthrough(req, res, url, buf, route, model) {
  const t0 = Date.now();
  const headers = { ...req.headers };
  for (const h of HOP_BY_HOP) delete headers[h];
  if (buf.length || !['GET', 'HEAD'].includes(req.method)) headers['content-length'] = String(buf.length);
  const up = https.request({ host: ANTHROPIC_HOST, port: 443, method: req.method, path: url, headers }, (upRes) => {
    const outHeaders = { ...upRes.headers };
    for (const h of HOP_BY_HOP) delete outHeaders[h];
    res.writeHead(upRes.statusCode, outHeaders);
    upRes.pipe(res);
    upRes.on('end', () => log({ route, model, status: upRes.statusCode, ms: Date.now() - t0 }));
  });
  up.on('error', (e) => {
    log({ route, model, error: e.message });
    if (!res.headersSent) sendJson(res, 502, anthropicError('api_error', 'bridge could not reach Anthropic: ' + e.message));
    else res.destroy();
  });
  res.on('close', () => up.destroy());
  up.end(buf);
}

function geminiErrorMessage(text, status) {
  try {
    const j = JSON.parse(text);
    if (j.error?.message) return j.error.message;
  } catch { /* not JSON */ }
  return `HTTP ${status} with no message from Google (the model may not be available to this project)`;
}

async function callGemini(body, res, { key, cache, limits }) {
  const t0 = Date.now();
  const model = body.model;
  const ireq = toInteraction(body, { cache, maxOutput: limits.get(geminiName(model)) || FALLBACK_MAX_OUTPUT });
  const stream = body.stream === true;
  if (stream) ireq.stream = true;

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  let up;
  try {
    up = await fetch(`${GEMINI_BASE}/interactions`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(ireq),
      signal: abort.signal,
    });
  } catch (e) {
    log({ route: 'gemini', model, error: e.message });
    return sendJson(res, 502, anthropicError('api_error', 'bridge could not reach Gemini: ' + e.message));
  }
  if (!up.ok) {
    const msg = geminiErrorMessage(await up.text(), up.status);
    log({ route: 'gemini', model, status: up.status, ms: Date.now() - t0, error: msg.slice(0, 300) });
    return sendJson(res, up.status, anthropicError(errorType(up.status), 'Gemini: ' + msg));
  }

  if (!stream) {
    const inter = await up.json();
    if (inter.status === 'failed') {
      const msg = (inter.errors || []).map((e) => e.message).join('; ') || 'interaction failed';
      log({ route: 'gemini', model, status: 500, error: msg });
      return sendJson(res, 500, anthropicError('api_error', 'Gemini: ' + msg));
    }
    const msg = fromInteraction(inter, model, cache);
    log({ route: 'gemini', model, status: 200, ms: Date.now() - t0, stop: msg.stop_reason, ...msg.usage });
    return sendJson(res, 200, msg);
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const tr = new StreamTranslator(model, cache);
  res.write(tr.start());
  const decoder = new TextDecoder();
  let buffer = '';
  let lastUsage = {};
  try {
    for await (const chunk of up.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const [events, rest] = parseSseChunk(buffer);
      buffer = rest;
      for (const ev of events) {
        if (ev.event_type === 'interaction.completed') lastUsage = ev.interaction?.usage || {};
        for (const out of tr.handle(ev)) res.write(out);
        if (tr.finished) break;
      }
      if (tr.finished) break;
    }
  } catch (e) {
    if (!abort.signal.aborted && !tr.finished) res.write(tr.fail('Gemini stream broke: ' + e.message));
  }
  if (!tr.finished && !abort.signal.aborted) res.write(tr.fail('Gemini stream ended before it finished'));
  res.end();
  log({ route: 'gemini', model, status: 200, stream: true, ms: Date.now() - t0, tools: tr.toolIds.length, ...usageOf(lastUsage) });
}

export function createServer({ key, token, cache, limits = new Map(), searchModel = '' }) {
  return http.createServer(async (req, res) => {
    try {
      let url = req.url || '/';
      if (url === '/health') return sendJson(res, 200, { ok: true });
      if (token) {
        const prefix = '/' + token;
        if (!(url === prefix || url.startsWith(prefix + '/'))) return sendJson(res, 403, anthropicError('permission_error', 'unknown bridge path'));
        url = url.slice(prefix.length) || '/';
      }
      const buf = await readBody(req);
      const pathname = url.split('?')[0];
      let body = null;
      if (req.method === 'POST' && (pathname === '/v1/messages' || pathname === '/v1/messages/count_tokens')) {
        try {
          body = JSON.parse(buf.toString('utf8'));
        } catch { /* not JSON: pass through */ }
      }
      if (!body || !isGeminiModel(body.model)) return passthrough(req, res, url, buf, 'claude', body?.model);

      if (pathname === '/v1/messages/count_tokens') {
        // Estimate: about 4 characters per token.
        return sendJson(res, 200, { input_tokens: Math.ceil(buf.length / 4) });
      }
      // WebSearch: Anthropic's search tool runs on Anthropic's servers. Run it on Gemini with
      // Google Search, or, if BRIDGE_SEARCH_MODEL names a Claude model, on that Claude model.
      if ((body.tools || []).some(isWebSearchTool)) {
        const model = searchModel || body.model;
        if (isGeminiModel(model)) return await searchOnGemini(body, res, { key, limits, model: geminiName(model) });
        const original = body.model;
        body.model = model;
        return passthrough(req, res, url, Buffer.from(JSON.stringify(body)), 'search', `${original} -> ${model}`);
      }
      return await callGemini(body, res, { key, cache, limits });
    } catch (e) {
      log({ route: 'bridge', error: e.stack || e.message });
      if (!res.headersSent) sendJson(res, 500, anthropicError('api_error', 'bridge error: ' + e.message));
      else res.end();
    }
  });
}

async function loadOutputLimits(key) {
  const limits = new Map();
  try {
    const r = await fetch(`${GEMINI_BASE}/models?pageSize=500`, { headers: { 'x-goog-api-key': key } });
    const j = await r.json();
    for (const m of j.models || []) if (m.outputTokenLimit) limits.set(geminiName(m.name), m.outputTokenLimit);
  } catch (e) {
    log({ route: 'startup', warning: 'could not load model limits: ' + e.message });
  }
  return limits;
}

async function main() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error('bridge: GEMINI_API_KEY is not set');
    process.exit(1);
  }
  delete process.env.GEMINI_API_KEY;
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const cache = new ThoughtCache(path.join(HOME_DIR, 'thoughts.jsonl'));
  const limits = new Map();
  const server = createServer({
    key,
    token: process.env.BRIDGE_TOKEN || '',
    cache,
    limits,
    searchModel: process.env.BRIDGE_SEARCH_MODEL || '',
  });
  // Long Gemini turns can take minutes: switch off Node's default request timeouts.
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  const listen = (port) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });
  let port;
  try {
    port = await listen(Number(process.env.BRIDGE_PORT || 4099));
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    port = await listen(0); // another claude-gemini session holds the port: take any free one
  }
  if (process.env.BRIDGE_PORT_FILE) fs.writeFileSync(process.env.BRIDGE_PORT_FILE, String(port));
  log({ route: 'startup', port, pid: process.pid });
  for (const [k, v] of await loadOutputLimits(key)) limits.set(k, v);

  // Exit if the wrapper that started us is gone (for example after kill -9).
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(0);
    }
  }, 5000);
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
  // Ctrl+C in the terminal must not stop the bridge while Claude Code keeps running.
  process.on('SIGINT', () => {});
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => {
    console.error('bridge failed to start:', e.message);
    process.exit(1);
  });
}
