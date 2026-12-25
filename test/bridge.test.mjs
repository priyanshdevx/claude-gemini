// Offline tests for the claude-gemini bridge. No network, no API key.
// Run: node --test ~/.claude-gemini/test/
import crypto from 'node:crypto';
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
  toVertex, fromVertex, VertexStreamTranslator, toVertexSearch, fromVertexSearch, GoogleToken, vertexBackend, UpstreamError,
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

// ---- Vertex AI backend ----
const sseEvents = (text) => text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));

test('vertex request: system, tools with full JSON schema, tool_choice, output limit', () => {
  const req = toVertex({
    model: 'gemini-4-argon',
    max_tokens: 64000,
    temperature: 0.5,
    stop_sequences: ['END'],
    system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Be brief.' }],
    tools: [
      { name: 'Read', description: 'Read a file', input_schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { file_path: { type: 'string' } }, additionalProperties: false } },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    tool_choice: { type: 'tool', name: 'Read' },
    messages: [{ role: 'user', content: 'hi' }],
  }, { maxOutput: 32768 });
  assert.deepEqual(req.systemInstruction, { parts: [{ text: 'You are Claude Code.\n\nBe brief.' }] });
  assert.deepEqual(req.generationConfig, { maxOutputTokens: 32768, temperature: 0.5, stopSequences: ['END'] });
  assert.equal(req.tools.length, 1);
  assert.equal(req.tools[0].functionDeclarations[0].name, 'Read');
  assert.equal(req.tools[0].functionDeclarations[0].parametersJsonSchema.additionalProperties, false);
  assert.deepEqual(req.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] } });
  assert.deepEqual(req.contents, [{ role: 'user', parts: [{ text: 'hi' }] }]);
});

test('vertex request: tool history replays signatures, falls back to the placeholder, maps results', () => {
  const cache = memCache();
  cache.set('toolu_a', { vsigs: { toolu_a: 'SIG_A' } });
  const req = toVertex({
    model: 'gemini-4-hydrogen',
    messages: [
      { role: 'user', content: 'read two files' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: 'a' } }, { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { file_path: 'b' } }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_a', content: 'AAA' },
        { type: 'tool_result', tool_use_id: 'toolu_b', is_error: true, content: [{ type: 'text', text: 'no such file' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }] },
        { type: 'text', text: 'go on' },
      ] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'claude thought' }, { type: 'tool_use', id: 'toolu_c', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', id: 'toolu_d', name: 'Bash', input: { command: 'pwd' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_c', content: 'x' }, { type: 'tool_result', tool_use_id: 'toolu_d', content: '/' }] },
    ],
  }, { cache });
  // Function responses get a turn of their own, before the other user parts.
  assert.deepEqual(req.contents.map((c) => c.role), ['user', 'model', 'user', 'user', 'model', 'user']);
  const [, m1, u1, u1b, m2] = req.contents;
  assert.deepEqual(m1.parts[0], { text: 'Reading.' });
  assert.deepEqual(m1.parts[1], { functionCall: { name: 'Read', args: { file_path: 'a' } }, thoughtSignature: 'SIG_A' });
  assert.equal(m1.parts[2].thoughtSignature, undefined); // parallel call without a signature of its own
  assert.deepEqual(u1.parts[0], { functionResponse: { name: 'Read', response: { result: 'AAA' } } });
  assert.deepEqual(u1.parts[1], { functionResponse: { name: 'Read', response: { error: 'no such file' } } });
  assert.equal(u1.parts.length, 2);
  assert.deepEqual(u1b.parts, [{ inlineData: { mimeType: 'image/png', data: 'iVBOR' } }, { text: 'go on' }]);
  // A turn with no stored signatures (made by Claude): placeholder on the first call only.
  assert.equal(m2.parts.length, 2);
  assert.equal(m2.parts[0].thoughtSignature, DUMMY_SIGNATURE);
  assert.equal(m2.parts[1].thoughtSignature, undefined);
});

test('vertex response: text and tool calls, stores signatures, maps usage', () => {
  const cache = memCache();
  const msg = fromVertex({
    candidates: [{ content: { role: 'model', parts: [
      { text: 'thinking...', thought: true },
      { text: 'Reading ' }, { text: 'both.' },
      { functionCall: { name: 'Read', args: { file_path: 'a' } }, thoughtSignature: 'S1' },
      { functionCall: { name: 'Read', args: { file_path: 'b' } } },
    ] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 600, candidatesTokenCount: 50, thoughtsTokenCount: 30 },
  }, 'gemini-4-argon', cache);
  assert.deepEqual(msg.content.map((b) => b.type), ['text', 'tool_use', 'tool_use']);
  assert.equal(msg.content[0].text, 'Reading both.');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.deepEqual(msg.usage, { input_tokens: 400, output_tokens: 80, cache_read_input_tokens: 600, cache_creation_input_tokens: 0 });
  const first = msg.content[1].id;
  assert.deepEqual(cache.get(first), { vsigs: { [first]: 'S1' } });
  assert.equal(fromVertex({ candidates: [{ content: { parts: [{ text: 'cut' }] }, finishReason: 'MAX_TOKENS' }] }, 'm').stop_reason, 'max_tokens');
});

test('vertex response: a refusal with no answer becomes an error', () => {
  assert.throws(() => fromVertex({ candidates: [{ finishReason: 'SAFETY' }] }, 'm'), (e) => e instanceof UpstreamError && /SAFETY/.test(e.message));
  assert.throws(() => fromVertex({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'm'), (e) => e.status === 400);
});

test('vertex stream: text, then parallel tool calls, then finish', () => {
  const cache = memCache();
  const tr = new VertexStreamTranslator('gemini-4-argon', cache);
  const chunks = [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Let me ' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'read them.' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'Read', args: { file_path: 'a' } }, thoughtSignature: 'SIG' }, { functionCall: { name: 'Read', args: { file_path: 'b' } } }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 } },
  ];
  const events = sseEvents([tr.start(), ...chunks.flatMap((c) => tr.handle(c)), ...tr.end()].join(''));
  assert.deepEqual(events.map((e) => e.type), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  assert.deepEqual(events.filter((e) => e.content_block).map((e) => e.content_block.type), ['text', 'tool_use', 'tool_use']);
  assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
  assert.deepEqual(events.at(-2).usage, { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const ids = events.filter((e) => e.content_block?.type === 'tool_use').map((e) => e.content_block.id);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(cache.get(ids[0]), { vsigs: { [ids[0]]: 'SIG' } });
  assert.equal(tr.finished, true);
});

test('vertex stream: an early end or a refusal becomes an error event', () => {
  const cut = new VertexStreamTranslator('m', memCache());
  cut.handle({ candidates: [{ content: { parts: [{ text: 'half' }] } }] });
  assert.equal(sseEvents(cut.end().join('')).at(-1).type, 'error');
  const refused = new VertexStreamTranslator('m', memCache());
  refused.handle({ candidates: [{ finishReason: 'SAFETY' }] });
  assert.match(sseEvents(refused.end().join('')).at(-1).error.message, /SAFETY/);
});

test('vertex search: Google Search tool, then queries, sources and summary from grounding metadata', async () => {
  const req = toVertexSearch(searchRequest({ blocked_domains: ['example.com'] }), { today: new Date('2026-12-24T00:00:00Z') });
  assert.deepEqual(req.tools, [{ googleSearch: {} }]);
  assert.match(req.systemInstruction.parts[0].text, /Today's date is 2026-12-24\. Never use sources from these domains: example\.com\./);
  const msg = await fromVertexSearch({
    candidates: [{ content: { parts: [{ text: 'Node.js 24 became LTS in October 2025.' }] }, finishReason: 'STOP',
      groundingMetadata: { webSearchQueries: ['node 24 lts'], groundingChunks: [{ web: { uri: R + 'R0', title: 'nodejs.org' } }, { web: { uri: R + 'R1', title: 'endoflife.date' } }, { web: { uri: R + 'R0', title: 'nodejs.org' } }] } }],
    usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
  }, 'gemini-4-argon', { resolve: fakeResolve });
  assert.equal(msg.content[0].input.query, 'node 24 lts');
  assert.deepEqual(msg.content[1].content.map((r) => r.url), ['https://nodejs.org/en/blog/release/v24.11.0', 'https://endoflife.date/nodejs']);
  assert.equal(msg.content[2].text, 'Node.js 24 became LTS in October 2025.');
  assert.equal(msg.usage.server_tool_use.web_search_requests, 1);
});

test('google login: refreshes from Application Default Credentials and reuses the token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-adc-'));
  const file = path.join(dir, 'adc.json');
  fs.writeFileSync(file, JSON.stringify({ type: 'authorized_user', client_id: 'cid', client_secret: 'cs', refresh_token: 'rt' }));
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, form: Object.fromEntries(new URLSearchParams(opts.body)) });
    return new Response(JSON.stringify({ access_token: 'tok' + calls.length, expires_in: 3600 }), { status: 200 });
  };
  const t = new GoogleToken({ file, fetchImpl, run: async () => assert.fail('gcloud must not run') });
  assert.equal(await t.get(), 'tok1');
  assert.equal(await t.get(), 'tok1');
  assert.equal(await t.get({ force: true }), 'tok2');
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.deepEqual(calls[0].form, { grant_type: 'refresh_token', refresh_token: 'rt', client_id: 'cid', client_secret: 'cs' });
  fs.rmSync(dir, { recursive: true });
});

test('google login: an expired login says how to sign in again; no ADC file uses the gcloud CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-adc-'));
  const file = path.join(dir, 'adc.json');
  fs.writeFileSync(file, JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' }));
  const expired = new GoogleToken({ file, fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'reauth related error (invalid_rapt)' }), { status: 400 }) });
  await assert.rejects(expired.get(), (e) => e.status === 401 && /invalid_rapt/.test(e.message) && /application-default login/.test(e.message));
  const viaCli = new GoogleToken({ file: path.join(dir, 'missing.json'), run: async (cmd, args) => (assert.deepEqual([cmd, ...args], ['gcloud', 'auth', 'print-access-token']), 'cli-token\n') });
  assert.equal(await viaCli.get(), 'cli-token');
  fs.rmSync(dir, { recursive: true });
});

test('server: Gemini on Vertex goes to the project URL with a bearer token, retrying once on 401', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  let forced = 0;
  const token = { get: async ({ force } = {}) => (force ? (forced++, 'fresh') : 'stale') };
  globalThis.fetch = async (url, opts) => {
    if (!String(url).includes('aiplatform.googleapis.com')) return realFetch(url, opts);
    seen.push({ url: String(url), auth: opts.headers.authorization, body: JSON.parse(opts.body) });
    if (opts.headers.authorization === 'Bearer stale') return new Response('{"error":{"message":"expired"}}', { status: 401 });
    const sse = ['{"candidates":[{"content":{"role":"model","parts":[{"text":"hi from vertex"}]}}]}',
      '{"candidates":[{"content":{"role":"model","parts":[{"text":""}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":3}}']
      .map((d) => `data: ${d}\r\n\r\n`).join('');
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const server = createServer({ backend: vertexBackend({ project: 'my-proj', location: 'global', token }), token: 'secret', cache: memCache() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}/secret/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-4-argon', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const events = sseEvents(await r.text());
    assert.equal(seen.length, 2);
    assert.equal(forced, 1);
    assert.equal(seen[1].url, 'https://aiplatform.googleapis.com/v1/projects/my-proj/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse');
    assert.equal(seen[1].auth, 'Bearer fresh');
    assert.deepEqual(seen[1].body.contents, [{ role: 'user', parts: [{ text: 'hi' }] }]);
    assert.equal(events.find((e) => e.delta?.type === 'text_delta').delta.text, 'hi from vertex');
    assert.equal(events.at(-1).type, 'message_stop');
    assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'end_turn');
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
});

test('vertex stream: replays a recorded Vertex response with parallel calls in separate chunks', () => {
  const cache = memCache();
  const tr = new VertexStreamTranslator('gemini-4-hydrogen', cache);
  const raw = fs.readFileSync(new URL('./fixtures/vertex-stream.sse', import.meta.url), 'utf8');
  const chunks = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  const events = sseEvents([tr.start(), ...chunks.flatMap((c) => tr.handle(c)), ...tr.end()].join(''));
  const tools = events.filter((e) => e.content_block?.type === 'tool_use');
  assert.deepEqual(tools.map((e) => e.content_block.name), ['Read', 'Read']);
  const inputs = events.filter((e) => e.delta?.type === 'input_json_delta').map((e) => JSON.parse(e.delta.partial_json).file_path);
  assert.deepEqual(inputs, ['/tmp/a.txt', '/tmp/b.txt']);
  assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
  const stored = cache.get(tools[0].content_block.id);
  assert.equal(Object.keys(stored.vsigs).length, 1);
  // The next request replays the stored signature on the first call only.
  const req = toVertex({ model: 'gemini-4-hydrogen', messages: [
    { role: 'user', content: 'read both' },
    { role: 'assistant', content: tools.map((e, i) => ({ type: 'tool_use', id: e.content_block.id, name: 'Read', input: { file_path: inputs[i] } })) },
    { role: 'user', content: tools.map((e) => ({ type: 'tool_result', tool_use_id: e.content_block.id, content: 'hello' })) },
  ] }, { cache });
  assert.equal(req.contents[1].parts[0].thoughtSignature, chunks[1].candidates[0].content.parts[0].thoughtSignature);
  assert.equal(req.contents[1].parts[1].thoughtSignature, undefined);
});

test('vertex search: a recorded grounded answer keeps its queries, sources and summary', async () => {
  const raw = JSON.parse(fs.readFileSync(new URL('./fixtures/vertex-search.json', import.meta.url), 'utf8'));
  const msg = await fromVertexSearch(raw, 'gemini-4-hydrogen', { resolve: async (urls) => new Map(urls.map((u, i) => [u, `https://site${i}.example/page`])) });
  assert.equal(msg.content[0].type, 'server_tool_use');
  assert.match(msg.content[0].input.query, /^Node\.js 24 LTS release date; /);
  const results = msg.content[1].content;
  assert.ok(results.length >= 3);
  assert.ok(results.every((r) => r.type === 'web_search_result' && r.url.startsWith('https://site') && r.title));
  assert.match(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), /October 28, 2025/);
  assert.equal(msg.usage.server_tool_use.web_search_requests, 3);
});

// Claude Code 2.1.358+: system messages mid-conversation, tool_addition blocks, deferred tools.
const deferredToolsRequest = () => ({
  model: 'gemini-4-argon',
  tools: [
    { name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    { name: 'DeferredToolPlaceholder', description: 'never call this tool', input_schema: { type: 'object', properties: {} }, defer_loading: true },
  ],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read calc.py' }] },
    { role: 'system', content: [
      { type: 'text', text: '# Environment\nPlatform: darwin' },
      { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'mcp__docs__read', description: 'Read a doc', input_schema: { type: 'object', properties: { id: { type: 'string' } } } } } },
      { type: 'tool_addition', tool: { type: 'tool_definition', definition: { name: 'Read', description: 'duplicate', input_schema: { type: 'object' } } } },
    ] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'calc.py' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_r', content: 'def add(a, b): return a - b' }] },
    { role: 'system', content: [{ type: 'text', text: 'Deferred tools are now available.' }] },
  ],
});

test('vertex request: system messages, added tools and deferred tools; function responses come before text', () => {
  const req = toVertex(deferredToolsRequest(), { cache: memCache() });
  assert.deepEqual(req.tools[0].functionDeclarations.map((f) => f.name), ['Read', 'mcp__docs__read']);
  assert.equal(req.tools[0].functionDeclarations[0].description, 'Read a file');
  assert.deepEqual(req.contents.map((c) => c.role), ['user', 'model', 'user', 'user']);
  assert.deepEqual(req.contents[0].parts, [{ text: 'read calc.py' }, { text: '<system-reminder>\n# Environment\nPlatform: darwin\n</system-reminder>' }]);
  assert.ok(req.contents[2].parts[0].functionResponse);
  assert.equal(req.contents[2].parts.length, 1);
  assert.deepEqual(req.contents[3].parts, [{ text: '<system-reminder>\nDeferred tools are now available.\n</system-reminder>' }]);
});

test('api-key request: system messages become reminders and added tools are declared', () => {
  const req = toInteraction(deferredToolsRequest(), { cache: memCache() });
  assert.deepEqual(req.tools.map((t) => t.name), ['Read', 'mcp__docs__read']);
  assert.deepEqual(req.input.map((s) => s.type), ['user_input', 'user_input', 'thought', 'function_call', 'function_result', 'user_input']);
  assert.match(req.input[1].content[0].text, /^<system-reminder>\n# Environment/);
  assert.match(req.input.at(-1).content[0].text, /Deferred tools are now available/);
});

test('google login: a service account key signs a JWT and trades it for a token', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-sa-'));
  const file = path.join(dir, 'sa.json');
  fs.writeFileSync(file, JSON.stringify({ type: 'service_account', client_email: 'bot@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' }));
  let form;
  const t = new GoogleToken({ file, fetchImpl: async (url, opts) => {
    form = Object.fromEntries(new URLSearchParams(opts.body));
    return new Response(JSON.stringify({ access_token: 'sa-token', expires_in: 3600 }), { status: 200 });
  } });
  assert.equal(await t.get(), 'sa-token');
  assert.equal(form.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [h, p, sig] = form.assertion.split('.');
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, sig, 'base64url'));
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.equal(claims.iss, 'bot@example.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/cloud-platform');
  fs.rmSync(dir, { recursive: true });
});
