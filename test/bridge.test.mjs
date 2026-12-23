// Offline tests for the claude-gemini bridge. No network, no API key.
// Run: node --test ~/.claude-gemini/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  isGeminiModel, toInteraction, fromInteraction, StreamTranslator, parseSseChunk,
  ThoughtCache, DUMMY_SIGNATURE, createServer,
  toSearchInteraction, fromSearchInteraction, messageSseBody,
} from '../bridge.mjs';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const memCache = () => new ThoughtCache(null);

test('routes only gemini-* model names to Gemini', () => {
  assert.equal(isGeminiModel('gemini-4-carbon'), true);
  assert.equal(isGeminiModel('models/gemini-4-carbon'), true);
  assert.equal(isGeminiModel('claude-opus-5-5'), false);
  assert.equal(isGeminiModel(undefined), false);
});

test('request: system, tools, limits and tool_choice', () => {
  const req = toInteraction({
    model: 'gemini-4-carbon',
    max_tokens: 64000,
    temperature: 1,
    system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Be brief.', cache_control: { type: 'ephemeral' } }],
    tools: [
      { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    tool_choice: { type: 'tool', name: 'Read' },
    messages: [{ role: 'user', content: 'hi' }],
  }, { maxOutput: 32768 });
  assert.equal(req.store, false);
  assert.equal(req.system_instruction, 'You are Claude Code.\n\nBe brief.');
  assert.equal(req.generation_config.max_output_tokens, 32768);
  assert.deepEqual(req.generation_config.tool_choice, { allowed_tools: { mode: 'any', tools: ['Read'] } });
  assert.deepEqual(req.tools.map((t) => t.name), ['Read']); // server tools are not sent to Gemini
  assert.deepEqual(req.input, [{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }]);
});

test('request: tool loop history keeps cached thoughts, falls back to the placeholder signature', () => {
  const cache = memCache();
  cache.set('call_1', { thoughts: [{ type: 'thought', signature: 'REAL' }], sigs: {} });
  const req = toInteraction({
    model: 'gemini-4-carbon',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read two files' }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'claude thoughts', signature: 'x' },
        { type: 'text', text: 'Reading.' },
        { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/a' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'A' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_claude', name: 'Read', input: { file_path: '/b' } }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_claude', content: [{ type: 'text', text: 'B' }], is_error: true },
        { type: 'text', text: '<system-reminder>x</system-reminder>' },
      ] },
    ],
  }, { cache });
  assert.deepEqual(req.input.map((s) => s.type), [
    'user_input', 'thought', 'model_output', 'function_call', 'function_result',
    'thought', 'function_call', 'function_result', 'user_input',
  ]);
  assert.equal(req.input[1].signature, 'REAL');
  assert.equal(req.input[5].signature, DUMMY_SIGNATURE);
  assert.deepEqual(req.input[4], { type: 'function_result', call_id: 'call_1', name: 'Read', result: [{ type: 'text', text: 'A' }] });
  assert.equal(req.input[7].is_error, true);
});

test('request: images in user turns and tool results', () => {
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const req = toInteraction({
    model: 'gemini-4-carbon',
    messages: [
      { role: 'user', content: [img, { type: 'text', text: 'what is this?' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [img] }] },
    ],
  });
  assert.deepEqual(req.input[0].content[0], { type: 'image', mime_type: 'image/png', data: 'AAAA' });
  assert.deepEqual(req.input.at(-1).result, [{ type: 'image', mime_type: 'image/png', data: 'AAAA' }]);
});

test('non-streaming response becomes an Anthropic message and stores thoughts', () => {
  const cache = memCache();
  const msg = fromInteraction({
    status: 'requires_action',
    steps: [
      { type: 'thought', signature: 'SIG' },
      { type: 'model_output', content: [{ type: 'text', text: 'Reading.' }] },
      { type: 'function_call', id: 'call_9', name: 'Read', arguments: { file_path: '/etc/hosts' } },
    ],
    usage: { total_input_tokens: 100, total_cached_tokens: 40, total_output_tokens: 10, total_thought_tokens: 5 },
  }, 'gemini-4-carbon', cache);
  assert.equal(msg.stop_reason, 'tool_use');
  assert.deepEqual(msg.content, [
    { type: 'text', text: 'Reading.' },
    { type: 'tool_use', id: 'call_9', name: 'Read', input: { file_path: '/etc/hosts' } },
  ]);
  assert.deepEqual(msg.usage, { input_tokens: 60, output_tokens: 15, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 });
  assert.deepEqual(cache.get('call_9').thoughts, [{ type: 'thought', signature: 'SIG' }]);
});

test('truncated response maps to max_tokens', () => {
  const msg = fromInteraction({ status: 'incomplete', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'cut' }] }] }, 'gemini-4-carbon');
  assert.equal(msg.stop_reason, 'max_tokens');
});

test('replay of a recorded Gemini stream (text + two parallel tool calls)', () => {
  const cache = memCache();
  const [events] = parseSseChunk(fixture('stream-tools.sse'));
  const tr = new StreamTranslator('gemini-4-carbon', cache);
  const out = [tr.start(), ...events.flatMap((e) => tr.handle(e))].join('');
  const [anth] = parseSseChunk(out);
  assert.deepEqual(anth.map((e) => e.type), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  const text = anth.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.equal(text, 'I will read both files for you now.');
  const tools = anth.filter((e) => e.content_block?.type === 'tool_use').map((e) => e.content_block.name);
  assert.deepEqual(tools, ['Read', 'Read']);
  const args = anth.filter((e) => e.delta?.type === 'input_json_delta').map((e) => JSON.parse(e.delta.partial_json));
  assert.deepEqual(args, [{ file_path: '/etc/hosts' }, { file_path: '/etc/shells' }]);
  assert.equal(anth.at(-2).delta.stop_reason, 'tool_use');
  assert.equal(tr.finished, true);
  // The thought signature from the stream is stored under the first tool call id.
  const first = anth.find((e) => e.content_block?.type === 'tool_use').content_block.id;
  assert.ok(cache.get(first).thoughts[0].signature.length > 20);
});

test('stream error event becomes an Anthropic error event', () => {
  const tr = new StreamTranslator('gemini-4-carbon');
  const [[ev]] = parseSseChunk(tr.handle({ event_type: 'error', error: { message: 'quota' } }).join(''));
  assert.equal(ev.type, 'error');
  assert.match(ev.error.message, /quota/);
});

test('thought cache survives a restart', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-')), 'thoughts.jsonl');
  new ThoughtCache(file).set('call_x', { thoughts: [{ type: 'thought', signature: 'S' }], sigs: {} });
  assert.equal(new ThoughtCache(file).get('call_x').thoughts[0].signature, 'S');
});

test('server: refuses requests without the bridge token, answers count_tokens for Gemini', async () => {
  const server = createServer({ key: 'unused', token: 'secret', cache: memCache() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await post('/v1/messages', { model: 'gemini-4-carbon' })).status, 403);
    const r = await post('/secret/v1/messages/count_tokens', { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello there' }] });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).input_tokens > 0);
  } finally {
    server.close();
  }
});

// ---- WebSearch on Gemini ----
// The request Claude Code's WebSearch tool sends (recorded from Claude Code 2.1.357).
const searchRequest = (extra = {}) => ({
  model: 'gemini-4-carbon',
  max_tokens: 32000,
  stream: true,
  system: [{ type: 'text', text: 'You run a web search for another Claude model. Search once, then reply with a brief summary of the results.' }],
  tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8, ...extra }],
  tool_choice: { type: 'auto' },
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Perform a web search for the query: Node.js 24 LTS release date' }] }],
});
const R = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/';
// Stands in for the HEAD requests: R0 and R1 resolve, R2 does not.
const fakeResolve = async (urls) => new Map(urls.map((u) => [u, { [R + 'R0']: 'https://nodejs.org/en/blog/release/v24.11.0', [R + 'R1']: 'https://endoflife.date/nodejs' }[u] || u]));

test('search request: Google Search tool, date and domain rules in the instructions', () => {
  const req = toSearchInteraction(searchRequest({ allowed_domains: ['nodejs.org'], blocked_domains: ['example.com'] }), 'gemini-4-hydrogen', {
    maxOutput: 65536,
    today: new Date('2026-12-23T10:00:00Z'),
  });
  assert.equal(req.model, 'gemini-4-hydrogen');
  assert.deepEqual(req.tools, [{ type: 'google_search' }]);
  assert.equal(req.generation_config.tool_choice, undefined);
  assert.match(req.system_instruction, /^You run a web search/);
  assert.match(req.system_instruction, /Today's date is 2026-12-23\./);
  assert.match(req.system_instruction, /Use only sources from these domains: nodejs\.org\./);
  assert.match(req.system_instruction, /Never use sources from these domains: example\.com\./);
  assert.equal(req.input[0].type, 'user_input');
});

test('search response: query, real source links without repeats, summary, billed search count', async () => {
  const inter = JSON.parse(fixture('search.json'));
  const msg = await fromSearchInteraction(inter, 'gemini-4-carbon', { resolve: fakeResolve });
  assert.deepEqual(msg.content.map((b) => b.type), ['server_tool_use', 'web_search_tool_result', 'text']);
  const [use, result, text] = msg.content;
  assert.equal(use.name, 'web_search');
  assert.equal(use.input.query, 'Node js 24 LTS release date; "Node.js 24.11.0" LTS release date');
  assert.equal(result.tool_use_id, use.id);
  assert.deepEqual(result.content.map((r) => r.url), ['https://nodejs.org/en/blog/release/v24.11.0', 'https://endoflife.date/nodejs', R + 'R2']);
  assert.ok(result.content.every((r) => r.type === 'web_search_result' && r.title));
  assert.match(text.text, /Node\.js 24/);
  assert.equal(msg.stop_reason, 'end_turn');
  assert.equal(msg.usage.server_tool_use.web_search_requests, 2);
  assert.equal(msg.usage.output_tokens, 252 + 326);
});

test('search response: allowed and blocked domains filter the sources', async () => {
  const inter = JSON.parse(fixture('search.json'));
  const only = await fromSearchInteraction(inter, 'gemini-4-carbon', { resolve: fakeResolve, allowed: ['endoflife.date'] });
  assert.deepEqual(only.content[1].content.map((r) => r.url), ['https://endoflife.date/nodejs']);
  const not = await fromSearchInteraction(inter, 'gemini-4-carbon', { resolve: fakeResolve, blocked: ['nodejs.org'] });
  assert.deepEqual(not.content[1].content.map((r) => r.url), ['https://endoflife.date/nodejs']);
});

test('search response: no search made still gives a well-formed answer', async () => {
  const msg = await fromSearchInteraction({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'No search needed.' }] }] }, 'gemini-4-carbon', {
    fallbackQuery: 'what is 2+2',
    resolve: fakeResolve,
  });
  assert.equal(msg.content[0].input.query, 'what is 2+2');
  assert.deepEqual(msg.content[1].content, []);
  assert.equal(msg.usage.server_tool_use.web_search_requests, 0);
});

test('server: WebSearch on a Gemini model streams Anthropic web_search blocks', async () => {
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      sent = JSON.parse(opts.body);
      return new Response(fixture('search.json'), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).startsWith(R)) return new Response(null, { status: 302, headers: { location: 'https://nodejs.org/x' } });
    return realFetch(url, opts);
  };
  const server = createServer({ key: 'unused', token: 'secret', cache: memCache() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/secret/v1/messages?beta=true`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(searchRequest()),
    });
    assert.equal(r.status, 200);
    assert.deepEqual(sent.tools, [{ type: 'google_search' }]);
    assert.equal(sent.model, 'gemini-4-carbon');
    const events = (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    assert.equal(events[0].type, 'message_start');
    assert.equal(events.at(-1).type, 'message_stop');
    const starts = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
    assert.deepEqual(starts, ['server_tool_use', 'web_search_tool_result', 'text']);
    const result = events.find((e) => e.content_block?.type === 'web_search_tool_result').content_block;
    assert.ok(result.content.length > 0 && result.content.every((x) => x.url === 'https://nodejs.org/x'));
    const query = events.find((e) => e.delta?.type === 'input_json_delta').delta.partial_json;
    assert.match(JSON.parse(query).query, /Node js 24/);
    assert.equal(events.find((e) => e.type === 'message_delta').usage.server_tool_use.web_search_requests, 2);
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('stream body helper: every block opens, carries its data, and closes', () => {
  const out = messageSseBody({ content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { output_tokens: 1 } });
  const types = out.split('\n').filter((l) => l.startsWith('event: ')).map((l) => l.slice(7));
  assert.deepEqual(types, ['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
});
