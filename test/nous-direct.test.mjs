import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";
import {
  createNousReasoningEnvelope,
  decodeNousReasoningEnvelope,
  assertNousDirectCredentialMetadata,
  assertNousDirectBinding,
  completionToResponsesBody,
  dispatchNousDirect,
  NOUS_BASE_URL,
  NOUS_DIRECT_HOST_GATE_ERROR_TYPE,
  NOUS_DIRECT_REQUEST_REJECTED_ERROR_TYPE,
  NOUS_DIRECT_PROVIDER_STOP_ERROR_TYPE,
  NOUS_DIRECT_PROVIDER_STOP_STATUS,
  NOUS_DIRECT_RECONCILE_ERROR_TYPE,
  NOUS_GATEWAY_MODEL,
  NOUS_MODEL_SLUG,
  NOUS_PROVIDER_ID,
  NOUS_UPSTREAM_MODEL,
  responsesInputToNousMessages,
  toNousChatRequest,
} from "../src/nous-direct.mjs";
import { createNousHostGateFetch } from "../src/nous-host-gate.mjs";

const MODEL = {
  slug: NOUS_MODEL_SLUG,
  gatewayModel: NOUS_GATEWAY_MODEL,
  provider: NOUS_PROVIDER_ID,
  upstreamModel: NOUS_UPSTREAM_MODEL,
};
const PROVIDER = {
  id: NOUS_PROVIDER_ID,
  kind: "openai-compatible",
  protocol: "openai-responses",
  responseAdapter: "nous-chat",
  baseUrl: NOUS_BASE_URL,
};
const INTERNAL_ROUTER_KEY = "test-internal-service-key-with-sufficient-length";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_KEY = "test-internal-service-key-with-sufficient-length";
const CALLER_KEY = "test-router-caller-capability-with-sufficient-length";

async function openPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(typeof address === "object" && address);
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function mockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(typeof address === "object" && address);
  return { server, port: address.port };
}

async function requestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function child(script, env) {
  const inheritedEnvironment = { ...process.env };
  for (const name of ["NOUS_API_KEY", "DEEPSEEK_API_KEY"]) delete inheritedEnvironment[name];
  const processHandle = spawn(process.execPath, [path.join(ROOT, "src", script)], {
    cwd: ROOT,
    env: { ...inheritedEnvironment, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  processHandle.stderr.setEncoding("utf8");
  let errors = "";
  processHandle.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  processHandle.testErrors = () => errors;
  return processHandle;
}

async function waitFor(url, processHandle, headers = {}) {
  const deadline = Date.now() + (process.platform === "win32" ? 30_000 : 5_000);
  while (Date.now() < deadline) {
    if (processHandle.exitCode !== null) {
      throw new Error(`Child exited early (${processHandle.exitCode}): ${processHandle.testErrors()}`);
    }
    try {
      const response = await fetch(url, { headers });
      if (response.ok) return;
    } catch {
      // Still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${url}: ${processHandle.testErrors()}`);
}

async function stopChild(processHandle) {
  if (processHandle.exitCode !== null || processHandle.signalCode !== null) return;
  processHandle.kill("SIGTERM");
  await new Promise((resolve) => processHandle.once("exit", resolve));
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

function isolatedRegistry(directory, baseUrl, credentialOverrides = {}) {
  const target = path.join(directory, "registry.json");
  writeFileSync(
    target,
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "nous",
          displayName: "Nous Portal Direct",
          kind: "openai-compatible",
          ownedBy: "nous",
          protocol: "openai-responses",
          responseAdapter: "nous-chat",
          baseUrl,
          credential: {
            environment: ["NOUS_API_KEY"],
            environmentOnly: true,
            label: "Nous API key",
            ...credentialOverrides,
          },
        },
      ],
      models: [
        {
          slug: "nous/deepseek/deepseek-v4.1-flash-1214",
          gatewayModel: "nous-deepseek-v4-1-flash-1214",
          upstreamModel: MODEL.upstreamModel,
          provider: "nous",
          listed: false,
          inputModalities: ["text"],
        },
      ],
    }),
  );
  return target;
}

function completion(message, overrides = {}) {
  return {
    id: "chatcmpl_nous_test",
    created: 42,
    model: MODEL.upstreamModel,
    choices: [{
      index: 0,
      message,
      finish_reason: Array.isArray(message.tool_calls) && message.tool_calls.length ? "tool_calls" : "stop",
    }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    ...overrides,
  };
}

test("Nous Direct translates exact max-effort request and complete multi-tool replay", () => {
  const firstArguments = '{"path":"/tmp/a","text":"line\\nraw"}';
  const secondArguments = '{"query":"alpha beta"}';
  const firstResult = '{"ok":true,"bytes":12}';
  const secondResult = "RAW RESULT\nWITH NEWLINE";
  const payload = {
    model: "nous-deepseek-v4-1-flash-1214",
    instructions: "Follow the operator's exact request.",
    reasoning: { effort: "max" },
    max_output_tokens: 200000,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "RAW REASONING\nUNCHANGED" }],
      },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "I will use both tools." }] },
      { type: "function_call", call_id: "call_1", name: "write_file", arguments: firstArguments },
      { type: "function_call", call_id: "call_2", name: "search", arguments: secondArguments },
      { type: "function_call_output", call_id: "call_1", output: firstResult },
      { type: "function_call_output", call_id: "call_2", output: secondResult },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
    tools: [
      {
        type: "function",
        name: "write_file",
        description: "Write one file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
    tool_choice: { type: "function", name: "write_file" },
    parallel_tool_calls: true,
  };

  const chat = toNousChatRequest(payload, MODEL.upstreamModel);
  assert.equal(chat.model, MODEL.upstreamModel);
  assert.equal(chat.reasoning_effort, "max");
  assert.equal(chat.max_tokens, 131072);
  assert.equal(chat.stream, false);
  assert.deepEqual(chat.tool_choice, { type: "function", function: { name: "write_file" } });
  assert.equal(chat.parallel_tool_calls, true);
  assert.deepEqual(chat.messages, [
    { role: "system", content: "Follow the operator's exact request." },
    { role: "user", content: "first" },
    {
      role: "assistant",
      content: "I will use both tools.",
      reasoning_content: "RAW REASONING\nUNCHANGED",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "write_file", arguments: firstArguments } },
        { id: "call_2", type: "function", function: { name: "search", arguments: secondArguments } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: firstResult },
    { role: "tool", tool_call_id: "call_2", content: secondResult },
    { role: "user", content: "continue" },
  ]);
  assert.doesNotMatch(JSON.stringify(chat), /tool result unavailable|interrupted or omitted/);
});

test("Nous Direct catalog disables the unsupported apply_patch custom tool", () => {
  const catalog = JSON.parse(readFileSync(path.join(ROOT, "config", "nous", "direct", "models.json"), "utf8"));
  const model = catalog.models.find((entry) => entry.slug === NOUS_MODEL_SLUG);
  assert.equal(model?.supportsApplyPatchTool, false);
});

test("Nous Direct maps plaintext agent handoffs to user messages without losing provenance", () => {
  const newTask = {
    type: "agent_message",
    author: "/root",
    recipient: "/root/critic",
    content: [{
      type: "input_text",
      text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\nInspect the fixture.\n",
    }],
  };
  const followup = {
    type: "agent_message",
    author: "/root",
    recipient: "/root/critic",
    content: [{
      type: "input_text",
      text: "Message Type: FOLLOWUP_TASK\nTask name: /root/critic\nSender: /root\nPayload:\nContinue the fixture.\n",
    }],
  };

  const messages = responsesInputToNousMessages([newTask, followup]);
  assert.deepEqual(messages, [
    { role: "user", content: newTask.content[0].text },
    { role: "user", content: followup.content[0].text },
  ]);
  assert.equal(newTask.type, "agent_message");
  assert.deepEqual(newTask.content, [{
    type: "input_text",
    text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\nInspect the fixture.\n",
  }]);
});

test("Nous Direct rejects unresolved agent-message encrypted content and keeps ordering guards", () => {
  assert.throws(
    () => responsesInputToNousMessages([{
      type: "agent_message",
      author: "/root",
      recipient: "/root/critic",
      content: [
        { type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" },
        { type: "encrypted_content", encrypted_content: "plaintext-or-ciphertext" },
      ],
    }]),
    /content\[1\] is not a supported text part/,
  );
  assert.throws(
    () => responsesInputToNousMessages([
      { type: "reasoning", summary: [{ type: "summary_text", text: "pending" }] },
      { type: "agent_message", content: [{ type: "input_text", text: "Message Type: FOLLOWUP_TASK\nPayload:\n" }] },
    ]),
    /interrupts an assistant reasoning turn/,
  );
  assert.throws(
    () => responsesInputToNousMessages([
      { type: "function_call", call_id: "call_pending", name: "exec_command", arguments: "{}" },
      { type: "agent_message", content: [{ type: "input_text", text: "Message Type: FOLLOWUP_TASK\nPayload:\n" }] },
    ]),
    /before all prior tool results/,
  );
  assert.throws(
    () => responsesInputToNousMessages([{
      type: "agent_message",
      content: [{ type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" }],
      tool_calls: [{ id: "must-not-be-dropped" }],
    }]),
    /agent_message tool_calls must use function_call items/,
  );
});

test("Nous Direct rejects malformed or unknown replay instead of repairing it", () => {
  assert.throws(
    () => responsesInputToNousMessages([{ type: "unknown_item", value: "must not be dropped" }]),
    /unsupported item type/,
  );
  assert.throws(
    () => responsesInputToNousMessages([
      { type: "function_call", call_id: "call_1", name: "tool", arguments: "{}" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "skip result" }] },
    ]),
    /before all prior tool results/,
  );
  assert.throws(
    () => responsesInputToNousMessages([
      { type: "function_call_output", call_id: "orphan", output: "must not be invented" },
    ]),
    /orphan function_call_output/,
  );
  for (const hostile of ["private-item-type-value", "private-role-value"]) {
    let error;
    try {
      responsesInputToNousMessages([
        hostile.includes("type")
          ? { type: hostile }
          : { type: "message", role: hostile, content: "secret" },
      ]);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.doesNotMatch(error.message, new RegExp(hostile));
  }
  assert.throws(
    () => responsesInputToNousMessages([
      { type: "function_call", call_id: "duplicate", name: "one", arguments: "{}" },
      { type: "function_call", call_id: "duplicate", name: "two", arguments: "{}" },
    ]),
    /repeats a function call id/,
  );
  assert.throws(
    () => toNousChatRequest({ input: "hi", reasoning: { effort: "high" } }, MODEL.upstreamModel),
    /effort max only/,
  );
  assert.throws(
    () => toNousChatRequest({ input: "hi", parallel_tool_calls: "yes" }, MODEL.upstreamModel),
    /parallel_tool_calls must be boolean/,
  );
});

import { nousPacer } from "../src/nous-direct.mjs";

test("a window-sized Flash turn waits past the full reset even after slow inference", () => {
  const p = nousPacer();
  const headers = new Headers({"x-ratelimit-remaining-tokens":"0", "x-ratelimit-limit-tokens":"720000",
    "x-ratelimit-reset-tokens":"49s", "x-ratelimit-reset-requests":"60s"});
  p.observe({status:200, started:0, now:75000, tokens:724812, headers});
  assert.ok(p.waitMs(135000) > 0);
  assert.equal(p.waitMs(140000), 0);
});

test("Nous pacing respects depleted tokens, Retry-After and exponential cooldown", () => {
  const p = nousPacer();
  const headers = new Headers({"x-ratelimit-limit-requests":"180", "x-ratelimit-remaining-requests":"177",
    "x-ratelimit-limit-tokens":"720000","x-ratelimit-remaining-tokens":"0","x-ratelimit-reset-tokens":"10.35s"});
  p.observe({status:200, started:0, now:18881, tokens:297925, headers});
  assert.equal(p.waitMs(18881), 11350);
  const failure = (now, retry) => {
    p.observe({status:429, started:now, now, headers:new Headers({"retry-after":retry})});
    return p.waitMs(now);
  };
  assert.equal(failure(40000,"45"),45000);
  assert.equal(failure(90000,"1"),30000);
  assert.equal(failure(125000,"1"),60000);
  p.observe({status:200, started:190000, now:191000, tokens:100});
  assert.equal(failure(200000,"1"),15000);
});

test("Nous carries native Goal context after a completed call, never as its result", () => {
  const call = { type: "function_call", call_id: "c", name: "create_goal", arguments: "{}" };
  const result = { type: "function_call_output", call_id: "c", output: "created" };
  const goal = { type: "function_call_output", namespace: "agent", name: "goal_objective", output: "Inspect logs" };
  const messages = responsesInputToNousMessages([call, result, goal]);
  assert.equal(messages.at(-1).role, "user");
  assert.ok(messages.at(-1).content.endsWith(goal.output));
  assert.throws(() => responsesInputToNousMessages([call, goal]), /call order/);
  assert.throws(() => responsesInputToNousMessages([{...goal, namespace: "unknown"}]), /orphan/);
});

test("Nous Direct preserves incoming task attribution without accepting orphan tool results", () => {
  const item = {type: "function_call_output", namespace: "codex_app", name: "create_thread",
    output: "<codex_delegation><source_thread_id>other</source_thread_id><input>read</input></codex_delegation>"};
  const [msg] = responsesInputToNousMessages([item]);
  const chat = toNousChatRequest({input: [item], tools: [{type: "web_search"},
    {type: "function", name: "local_read", parameters: {type: "object"}}]}, MODEL.upstreamModel);
  assert.deepEqual(chat.tools.map(t => t.function.name), ["local_read"]);
  assert.equal(msg.role, "user");
  assert.ok(msg.content.endsWith(item.output));
  assert.throws(() => responsesInputToNousMessages([{...item, call_id: "missing"}]), /orphan/);
  assert.throws(() => responsesInputToNousMessages([{...item, name: "other"}]), /orphan/);
});

test("Nous Direct replays long histories without counting earlier calls against the next turn", () => {
  const input = [{ type: "message", role: "user", content: "inspect" }];
  for (let i = 0; i < 20; i++) {
    if (i % 2) input.push({ type: "message", role: "assistant", content: "checking" });
    input.push({ type: "function_call", name: "inspect", call_id: "id_" + i, arguments: "{}" },
      { type: "function_call_output", call_id: "id_" + i, output: String(i) });
  }
  const messages = responsesInputToNousMessages(input);
  assert.deepEqual(messages.filter(m => m.role === "tool").map(m => m.content),
    Array.from({ length: 20 }, (_, i) => String(i)));
});

test("Nous Direct preserves readable foreign reasoning as assistant context", () => {
  const summaryContext = responsesInputToNousMessages([
    {
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Foreign model summary" }],
      encrypted_content: "gAAAAA-foreign-model-ciphertext",
    },
  ]);
  assert.deepEqual(summaryContext, [{ role: "assistant", content: "Foreign model summary" }]);

  const contentContext = responsesInputToNousMessages([
    {
      type: "reasoning",
      summary: [],
      content: [{ type: "output_text", text: "Readable typed content" }],
      encrypted_content: "gAAAAA-foreign-model-ciphertext",
    },
  ]);
  assert.deepEqual(contentContext, [{ role: "assistant", content: "Readable typed content" }]);

  assert.throws(
    () => responsesInputToNousMessages([{
      type: "reasoning",
      summary: [],
      content: [],
      encrypted_content: "gAAAAA-no-readable-summary",
    }]),
    /fresh task packet/,
  );
});

test("Nous Direct authenticates only its own reasoning envelope prefix", () => {
  const envelope = createNousReasoningEnvelope({
    internalKey: INTERNAL_ROUTER_KEY,
    model: MODEL.upstreamModel,
    text: "Nous-owned reasoning",
  });
  const last = envelope.at(-1);
  const tampered = `${envelope.slice(0, -1)}${last === "A" ? "B" : "A"}`;
  assert.throws(
    () => responsesInputToNousMessages([{
      type: "reasoning",
      summary: [{ type: "summary_text", text: "Nous-owned reasoning" }],
      encrypted_content: tampered,
    }], undefined, {
      internalKey: INTERNAL_ROUTER_KEY,
      upstreamModel: MODEL.upstreamModel,
    }),
    /authentication failed|malformed/,
  );
});

test("Nous Direct credential metadata stays environment-only and exact", () => {
  const valid = {
    ...PROVIDER,
    credential: {
      environment: ["NOUS_API_KEY"],
      environmentOnly: true,
      label: "Nous API key",
    },
  };
  assert.equal(assertNousDirectCredentialMetadata(valid).environment[0], "NOUS_API_KEY");
  for (const credential of [
    { ...valid.credential, environmentOnly: false, file: "nous-api-key.secret" },
    { ...valid.credential, environment: ["OTHER_API_KEY"] },
    { ...valid.credential, file: "nous-api-key.secret" },
  ]) {
    assert.throws(
      () => assertNousDirectCredentialMetadata({ ...valid, credential }),
      /environment-only NOUS_API_KEY credential/,
    );
  }
  assert.throws(
    () => assertNousDirectCredentialMetadata({ ...valid, responseAdapter: "openai-chat" }),
    /environment-only NOUS_API_KEY credential/,
  );
});

test("Nous Direct keeps the Responses request contract explicit", () => {
  const omitted = toNousChatRequest({ input: "hello" }, MODEL.upstreamModel);
  assert.equal(omitted.stream, false);
  assert.throws(
    () => toNousChatRequest({ input: "hello", stream: "true" }, MODEL.upstreamModel),
    /stream must be boolean/,
  );
  assert.deepEqual(
    toNousChatRequest({ input: "hello", text: { format: { type: "json_object" } } }, MODEL.upstreamModel)
      .response_format,
    { type: "json_object" },
  );
  assert.deepEqual(
    toNousChatRequest({ input: "hello", response_format: { type: "json_object" } }, MODEL.upstreamModel)
      .response_format,
    { type: "json_object" },
  );
  assert.equal(
    toNousChatRequest({
      input: "hello",
      tools: [{ type: "function", name: "fixture", parameters: { type: "object" }, strict: true }],
    }, MODEL.upstreamModel).tools[0].function.strict,
    true,
  );
  assert.throws(
    () => toNousChatRequest({ input: "hello", text: { format: { type: "json_schema", name: "x", schema: {} } } }, MODEL.upstreamModel),
    /does not support json_schema/,
  );
  assert.throws(
    () => toNousChatRequest({ input: "hello", response_format: { type: "json_object", extra: true } }, MODEL.upstreamModel),
    /json_object format has unsupported fields/,
  );
  assert.throws(
    () => toNousChatRequest({ input: "hello", tool_choice: { type: "function", name: "missing" }, tools: [] }, MODEL.upstreamModel),
    /undeclared function/,
  );
  const manyTools = toNousChatRequest({
    input: "hello",
    tools: Array.from({ length: 17 }, (_, index) => ({
      type: "function",
      name: `tool_${index}`,
      parameters: { type: "object" },
    })),
  }, MODEL.upstreamModel);
  assert.equal(manyTools.tools.length, 17);
  assert.throws(
    () => toNousChatRequest({
      input: "hello",
      tools: [
        { type: "function", name: "duplicate", parameters: { type: "object" } },
        { type: "function", name: "duplicate", parameters: { type: "object" } },
      ],
    }, MODEL.upstreamModel),
    /repeats a function name/,
  );
  assert.throws(
    () => toNousChatRequest({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        ...Array.from({ length: 17 }, (_, index) => ({
          type: "function_call",
          call_id: `call_${index}`,
          name: "fixture",
          arguments: "{}",
        })),
      ],
    }, MODEL.upstreamModel),
    /more than 16 function calls/,
  );
});

test("Nous Direct preserves returned reasoning, ordered call ids, and raw arguments", () => {
  const argumentsOne = '{"target":"/root/a","payload":"x\\ny"}';
  const argumentsTwo = '{"target":"/root/b"}';
  const adapted = completionToResponsesBody(
    completion({
      role: "assistant",
      content: "tool preface",
      reasoning_content: "PROVIDER RAW REASONING",
      tool_calls: [
        { id: "provider_call_1", type: "function", function: { name: "send", arguments: argumentsOne } },
        { id: "provider_call_2", type: "function", function: { name: "wait", arguments: argumentsTwo } },
      ],
    }),
    MODEL.upstreamModel,
    true,
  );
  assert.equal(adapted.contentType, "text/event-stream; charset=utf-8");
  assert.match(adapted.body, /PROVIDER RAW REASONING/);
  const completedLine = adapted.body
    .split("\n")
    .find((line, index, lines) => lines[index - 1] === "event: response.completed" && line.startsWith("data: "));
  assert.ok(completedLine);
  const output = JSON.parse(completedLine.slice(6)).response.output;
  assert.equal(output[0].type, "reasoning");
  assert.equal(output[0].summary[0].text, "PROVIDER RAW REASONING");
  assert.equal(output[1].type, "message");
  assert.equal(output[1].content[0].text, "tool preface");
  assert.deepEqual(
    output.filter((item) => item.type === "function_call").map((item) => ({
      call_id: item.call_id,
      name: item.name,
      arguments: item.arguments,
    })),
    [
      { call_id: "provider_call_1", name: "send", arguments: argumentsOne },
      { call_id: "provider_call_2", name: "wait", arguments: argumentsTwo },
    ],
  );
});

test("Nous Direct preserves present-empty reasoning_content on tool turns", () => {
  const envelope = createNousReasoningEnvelope({
    internalKey: INTERNAL_ROUTER_KEY,
    model: MODEL.upstreamModel,
    text: "",
  });
  assert.deepEqual(
    decodeNousReasoningEnvelope(envelope, {
      internalKey: INTERNAL_ROUTER_KEY,
      expectedModel: MODEL.upstreamModel,
      visibleText: "",
    }),
    { text: "", details: undefined },
  );

  const adapted = JSON.parse(
    completionToResponsesBody(
      completion({
        role: "assistant",
        content: null,
        reasoning_content: "",
        tool_calls: [{
          id: "provider_call_empty_reasoning",
          type: "function",
          function: { name: "send", arguments: "{}" },
        }],
      }),
      MODEL.upstreamModel,
      false,
      { internalKey: INTERNAL_ROUTER_KEY, toolNames: ["send"] },
    ).body,
  );
  assert.equal(adapted.output[0].type, "reasoning");
  assert.equal(adapted.output[0].summary[0].text, "");
  assert.match(adapted.output[0].encrypted_content, /^cr-nous-r1:/);
  const replay = toNousChatRequest({
    input: [
      adapted.output[0],
      adapted.output[1],
      { type: "function_call_output", call_id: "provider_call_empty_reasoning", output: "sent" },
    ],
    reasoning: { effort: "max" },
  }, MODEL.upstreamModel, { internalKey: INTERNAL_ROUTER_KEY });
  assert.equal(replay.messages[0].reasoning_content, "");
});

test("Nous Direct dispatches once to Chat Completions and never invents a Responses upstream", async () => {
  const attempts = [];
  const upstream = completion({ role: "assistant", content: "done", reasoning_content: "raw" });
  const response = await dispatchNousDirect({
    payload: { input: "hello", reasoning: { effort: "max" } },
    model: MODEL,
    provider: PROVIDER,
    credential: "TEST_NOUS_KEY",
    baseUrl: NOUS_BASE_URL,
    internalKey: INTERNAL_ROUTER_KEY,
    fetchImpl: async (url, init) => {
      attempts.push({ url, init, body: JSON.parse(init.body) });
      return new Response(JSON.stringify(upstream), {
        status: 200,
        headers: { "Content-Type": "application/json", "x-ratelimit-remaining": "7" },
      });
    },
  });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].url, `${NOUS_BASE_URL}/chat/completions`);
  assert.doesNotMatch(attempts[0].url, /\/responses$/);
  assert.equal(attempts[0].init.redirect, "error");
  assert.equal(attempts[0].body.model, MODEL.upstreamModel);
  assert.equal(attempts[0].body.reasoning_effort, "max");
  assert.equal(attempts[0].body.max_tokens, 131072);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-ratelimit-remaining"), "7");
  assert.match(response.headers.get("content-type"), /application\/json/);
  const body = await response.json();
  assert.equal(body.output.find((item) => item.type === "message").content[0].text, "done");
});

test("Nous Direct types request rejection before any provider fetch", async () => {
  let fetchCalls = 0;
  const assertRejectedBeforeFetch = async (payload, expectedStatus = 400) => {
    await assert.rejects(
      dispatchNousDirect({
        payload,
        model: MODEL,
        provider: PROVIDER,
        credential: "TEST_NOUS_KEY",
        baseUrl: NOUS_BASE_URL,
        internalKey: INTERNAL_ROUTER_KEY,
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("must not fetch");
        },
      }),
      (error) =>
        error?.type === NOUS_DIRECT_REQUEST_REJECTED_ERROR_TYPE &&
        error?.code === "nous_direct_invalid_request" &&
        error?.status === expectedStatus,
    );
  };

  await assertRejectedBeforeFetch({
    input: "hello",
    tools: [{ type: "custom", name: "apply_patch", parameters: { type: "object" } }],
  });
  await assertRejectedBeforeFetch({
    input: [{
      type: "agent_message",
      author: "/root",
      recipient: "/root/critic",
      content: [
        { type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" },
        { type: "encrypted_content", encrypted_content: "unresolved" },
      ],
    }],
  });
  assert.equal(fetchCalls, 0);
});

test("Nous Direct rejects returned tools outside the flattened request set", () => {
  assert.throws(
    () => completionToResponsesBody(
      completion({
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "provider_call_unknown",
          type: "function",
          function: { name: "not_requested", arguments: "{}" },
        }],
      }),
      MODEL.upstreamModel,
      false,
      { internalKey: INTERNAL_ROUTER_KEY, toolNames: ["requested"] },
    ),
    /tool name that was not requested/,
  );
});

test("Nous Direct fails closed on provider, model, and origin binding mismatches", async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    throw new Error("must not fetch");
  };
  const cases = [
    { provider: { ...PROVIDER, id: "other" } },
    { provider: { ...PROVIDER, baseUrl: "https://other.example/v1" } },
    { model: { ...MODEL, upstreamModel: "deepseek/other" } },
    { baseUrl: "https://other.example/v1" },
  ];
  for (const override of cases) {
    await assert.rejects(
      dispatchNousDirect({
        payload: { input: "hello" },
        model: override.model || MODEL,
        provider: override.provider || PROVIDER,
        credential: "TEST_NOUS_KEY",
        baseUrl: override.baseUrl || NOUS_BASE_URL,
        internalKey: INTERNAL_ROUTER_KEY,
        fetchImpl,
      }),
      (error) => error?.code === "nous_direct_binding",
    );
  }
  assert.equal(attempts, 0);
});

test("Nous Direct bounds response bodies before allocating a completion", async () => {
  let attempts = 0;
  await assert.rejects(
    dispatchNousDirect({
      payload: { input: "hello" },
      model: MODEL,
      provider: PROVIDER,
      credential: "TEST_NOUS_KEY",
      baseUrl: NOUS_BASE_URL,
      internalKey: INTERNAL_ROUTER_KEY,
      fetchImpl: async () => {
        attempts += 1;
        return new Response('{"too":"large"}', {
          status: 200,
          headers: { "content-length": String(17 * 1024 * 1024) },
        });
      },
    }),
    /exceeded the local response limit/,
  );
  assert.equal(attempts, 1);
});

test("Nous Direct rejects malformed UTF-8 and bounds adapted encryption/SSE expansion", async () => {
  await assert.rejects(
    dispatchNousDirect({
      payload: { input: "hello" },
      model: MODEL,
      provider: PROVIDER,
      credential: "TEST_NOUS_KEY",
      baseUrl: NOUS_BASE_URL,
      internalKey: INTERNAL_ROUTER_KEY,
      fetchImpl: async () => new Response(Buffer.from([0x7b, 0xc3, 0x28, 0x7d]), { status: 200 }),
    }),
    (error) =>
      error?.type === NOUS_DIRECT_RECONCILE_ERROR_TYPE &&
      error?.code === "nous_direct_invalid_utf8" &&
      error?.status === 400 &&
      error?.originalHttpStatus === 200,
  );

  const largeReasoning = "x".repeat(12 * 1024 * 1024);
  await assert.rejects(
    dispatchNousDirect({
      payload: { input: "hello", reasoning: { effort: "max" }, stream: true },
      model: MODEL,
      provider: PROVIDER,
      credential: "TEST_NOUS_KEY",
      baseUrl: NOUS_BASE_URL,
      internalKey: INTERNAL_ROUTER_KEY,
      fetchImpl: async () => new Response(
        JSON.stringify(completion({
          role: "assistant",
          content: "done",
          reasoning_content: largeReasoning,
        })),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    }),
    (error) =>
      error?.type === NOUS_DIRECT_RECONCILE_ERROR_TYPE &&
      error?.code === "nous_direct_adapted_response_too_large" &&
      error?.status === 400 &&
      error?.originalHttpStatus === 200,
  );
});

test("Nous Direct sanitizes postcontact HTTP failures before they can be retried", async () => {
  const response = await dispatchNousDirect({
    payload: { input: "hello", reasoning: { effort: "max" } },
    model: MODEL,
    provider: PROVIDER,
    credential: "TEST_NOUS_KEY",
    baseUrl: NOUS_BASE_URL,
    internalKey: INTERNAL_ROUTER_KEY,
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { message: "provider secret response must not escape" } }),
      { status: 503, headers: { "X-Provider-Secret": "must-not-escape" } },
    ),
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-provider-secret"), null);
  const body = await response.json();
  assert.equal(body.error.type, NOUS_DIRECT_RECONCILE_ERROR_TYPE);
  assert.equal(body.error.provider_contacted, true);
  assert.equal(body.error.provider_execution_may_have_completed, true);
  assert.equal(body.error.tools_not_exposed, true);
  assert.equal(body.error.original_http_status, 503);
  assert.equal(body.error.retryable, false);
  assert.equal(body.error.no_resend, true);
  assert.doesNotMatch(JSON.stringify(body), /provider secret|must-not-escape/);
});

test("buffered Nous agent recovery respects reset and discards truncated tool output", async () => {
  const waits = [], budgets = [];
  const options = {
    payload: { input: "hello", stream: true, tools: [{ type: "function", name: "read", parameters: { type: "object" } }] },
    model: MODEL, provider: PROVIDER, credential: "TEST_NOUS_KEY",
    baseUrl: NOUS_BASE_URL, internalKey: INTERNAL_ROUTER_KEY,
    sleep: async (ms) => waits.push(ms),
    fetchImpl: async (_, init) => {
      budgets.push(JSON.parse(init.body).max_tokens);
      if (budgets.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "40" } });
      if (budgets.length === 2) {
        const partial = completion({ role: "assistant", tool_calls: [
          { id: "discard_me", type: "function", function: { name: "read", arguments: "{" } },
        ] });
        partial.choices[0].finish_reason = "length";
        return Response.json(partial);
      }
      return Response.json(completion({ role: "assistant", content: "recovered" }));
    },
  };
  const body = await (await dispatchNousDirect(options)).text();
  assert.match(body, /recovered/);
  assert.doesNotMatch(body, /discard_me/);
  assert.ok(waits[0] >= 39000);
  assert.deepEqual(budgets, [65536, 65536, 131072]);
  let attempts = 0;
  await assert.rejects(dispatchNousDirect({ ...options, fetchImpl: async () => {
    attempts++;
    if (attempts === 1) throw new TypeError("connection reset");
    return new Response("invalid");
  } }), { code: "nous_direct_invalid_json" });
  assert.equal(attempts, 3);
  const controller = new AbortController();
  await assert.rejects(dispatchNousDirect({ ...options, signal: controller.signal,
    sleep: async () => controller.abort(),
    fetchImpl: async () => { attempts++; return new Response(null, { status: 429 }); },
  }), { name: "AbortError" });
  assert.equal(attempts, 4);
  const stop = await dispatchNousDirect({ ...options, fetchImpl: async () => {
    attempts++;
    return new Response(null, { status: 402 });
  } });
  assert.equal(stop.status, 402);
  assert.equal(attempts, 5);
});

test("single-shot Nous requests never retry", async (t) => {
  await t.test("HTTP 402", async () => {
    let attempts = 0;
    const response = await dispatchNousDirect({
      payload: { input: "hello", reasoning: { effort: "max" } },
      model: MODEL,
      provider: PROVIDER,
      credential: "TEST_NOUS_KEY",
      baseUrl: NOUS_BASE_URL,
      internalKey: INTERNAL_ROUTER_KEY,
      fetchImpl: async () => {
        attempts += 1;
        return new Response('{"error":{"message":"credit exhausted"}}', { status: 402 });
      },
    });
    assert.equal(attempts, 1);
    assert.equal(response.status, NOUS_DIRECT_PROVIDER_STOP_STATUS);
    const body = await response.json();
    assert.equal(body.error.type, NOUS_DIRECT_PROVIDER_STOP_ERROR_TYPE);
    assert.equal(body.error.retryable, false);
    assert.equal(body.error.no_resend, true);
  });

  await t.test("redirect", async () => {
    let attempts = 0;
    const response = await dispatchNousDirect({
      payload: { input: "hello", reasoning: { effort: "max" } },
      model: MODEL,
      provider: PROVIDER,
      credential: "TEST_NOUS_KEY",
      baseUrl: NOUS_BASE_URL,
      internalKey: INTERNAL_ROUTER_KEY,
      fetchImpl: async (_url, init) => {
        attempts += 1;
        assert.equal(init.redirect, "error");
        return new Response(null, { status: 307, headers: { Location: "https://other.invalid/v1" } });
      },
    });
    assert.equal(attempts, 1);
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.type, NOUS_DIRECT_RECONCILE_ERROR_TYPE);
    assert.equal(body.error.original_http_status, 307);
    assert.equal(body.error.retryable, false);
    assert.equal(body.error.no_resend, true);
  });

  await t.test("transport error", async () => {
    let attempts = 0;
    await assert.rejects(
      dispatchNousDirect({
        payload: { input: "hello", reasoning: { effort: "max" } },
        model: MODEL,
        provider: PROVIDER,
        credential: "TEST_NOUS_KEY",
        baseUrl: NOUS_BASE_URL,
        internalKey: INTERNAL_ROUTER_KEY,
        fetchImpl: async () => {
          attempts += 1;
          throw new TypeError("fetch failed");
        },
      }),
      (error) =>
        error?.type === NOUS_DIRECT_RECONCILE_ERROR_TYPE &&
        error?.code === "nous_direct_reconcile_required" &&
        error?.status === 400 &&
        error?.providerContacted === true,
    );
    assert.equal(attempts, 1);
  });

  await t.test("empty completion", async () => {
    let attempts = 0;
    await assert.rejects(
      dispatchNousDirect({
        payload: { input: "hello", reasoning: { effort: "max" } },
        model: MODEL,
        provider: PROVIDER,
        credential: "TEST_NOUS_KEY",
        baseUrl: NOUS_BASE_URL,
        internalKey: INTERNAL_ROUTER_KEY,
        fetchImpl: async () => {
          attempts += 1;
          return new Response(JSON.stringify(completion({ role: "assistant", content: null })), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      }),
      (error) =>
        error?.status === 400 &&
        error?.type === NOUS_DIRECT_RECONCILE_ERROR_TYPE &&
        error?.code === "nous_direct_empty_completion" &&
        error?.providerContacted === true,
    );
    assert.equal(attempts, 1);
  });
});

test("Nous Direct validates exact response identity, finish state, and reasoning variants", () => {
  assert.throws(
    () => completionToResponsesBody(
      completion({ role: "assistant", content: "wrong model" }, { model: "deepseek/other" }),
      MODEL.upstreamModel,
      false,
    ),
    /model identity/,
  );
  for (const finishReason of ["length", "content_filter", null]) {
    const payload = completion({ role: "assistant", content: "partial" });
    payload.choices[0].finish_reason = finishReason;
    assert.throws(
      () => completionToResponsesBody(payload, MODEL.upstreamModel, false),
      /finish reason/,
    );
  }
  const reasoningPayload = completion({
    role: "assistant",
    content: "done",
    reasoning: "RAW reasoning alternative",
  });
  const reasoningResponse = JSON.parse(
    completionToResponsesBody(reasoningPayload, MODEL.upstreamModel, false).body,
  );
  assert.equal(reasoningResponse.output[0].summary[0].text, "RAW reasoning alternative");
  const reasoningDetails = [{ type: "reasoning.text", text: "opaque provider detail" }];
  const detailResponse = JSON.parse(
    completionToResponsesBody(
      completion({
        role: "assistant",
        content: "done",
        reasoning_content: "visible replay text",
        reasoning_details: reasoningDetails,
      }),
      MODEL.upstreamModel,
      false,
      { internalKey: INTERNAL_ROUTER_KEY },
    ).body,
  );
  assert.equal(detailResponse.output[0].reasoning_details, undefined);
  assert.match(detailResponse.output[0].encrypted_content, /^cr-nous-r1:/);
  const nativeSerdeReasoning = JSON.parse(JSON.stringify({
    type: detailResponse.output[0].type,
    id: detailResponse.output[0].id,
    status: detailResponse.output[0].status,
    summary: detailResponse.output[0].summary,
    encrypted_content: detailResponse.output[0].encrypted_content,
  }));
  const replay = toNousChatRequest({
    input: [
      nativeSerdeReasoning,
      { type: "function_call", call_id: "call_detail", name: "fixture", arguments: "{}" },
      { type: "function_call_output", call_id: "call_detail", output: "fixture-result" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
    ],
    reasoning: { effort: "max" },
  }, MODEL.upstreamModel, { internalKey: INTERNAL_ROUTER_KEY });
  assert.deepEqual(replay.messages[0].reasoning_details, reasoningDetails);
  const envelopeLast = nativeSerdeReasoning.encrypted_content.at(-1);
  const tamperedEnvelope = `${nativeSerdeReasoning.encrypted_content.slice(0, -1)}${envelopeLast === "A" ? "B" : "A"}`;
  assert.throws(
    () => toNousChatRequest({
      input: [{
        type: "reasoning",
        summary: [{ type: "summary_text", text: "tampered visible summary" }],
        encrypted_content: nativeSerdeReasoning.encrypted_content,
      }, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }],
    }, MODEL.upstreamModel, { internalKey: INTERNAL_ROUTER_KEY }),
    /disagrees with its visible summary/,
  );
  assert.throws(
    () => toNousChatRequest({
      input: [{
        type: "reasoning",
        summary: [{ type: "summary_text", text: "visible replay text" }],
        encrypted_content: tamperedEnvelope,
      }, { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }],
    }, MODEL.upstreamModel, { internalKey: INTERNAL_ROUTER_KEY }),
    /authentication failed|malformed/,
  );
  assert.throws(
    () => completionToResponsesBody(
      completion({
        role: "assistant",
        content: "done",
        reasoning_content: "one",
        reasoning: "two",
      }),
      MODEL.upstreamModel,
      false,
    ),
    /ambiguous plaintext reasoning fields/,
  );
});

test("API forwarder refuses a noncanonical Nous origin before attaching the provider key", async () => {
  const requests = [];
  const upstream = await mockServer(async (request, response) => {
    requests.push({ url: request.url, headers: request.headers, body: await requestJson(request) });
    const body = JSON.stringify(
      completion({ role: "assistant", content: "adapter ok", reasoning_content: "raw provider thought" }),
    );
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) });
    response.end(body);
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "nous-forwarder-"));
  const port = await openPort();
  const forwarder = child("api-forwarder.mjs", {
    MODEL_ROUTER_REGISTRY: isolatedRegistry(testRoot, `http://127.0.0.1:${upstream.port}/v1`),
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_ROUTER_API_PORT: String(port),
    CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    NOUS_API_KEY: "",
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`http://127.0.0.1:${port}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "responses/nous-deepseek-v4-1-flash-1214",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
        stream: true,
        reasoning: { effort: "max" },
      }),
    });
    assert.equal(response.status, 400, forwarder.testErrors());
    assert.equal(requests.length, 0, "binding failure must not reach the upstream origin");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("API forwarder rejects file-backed Nous metadata before credential lookup or fetch", async () => {
  const requests = [];
  const upstream = await mockServer(async (request, response) => {
    requests.push(request.url);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(completion({ role: "assistant", content: "must not reach upstream" })));
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "nous-forwarder-metadata-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(path.join(stateDir, "nous-api-key.secret"), { recursive: true, mode: 0o700 });
  const port = await openPort();
  const forwarder = child("api-forwarder.mjs", {
    MODEL_ROUTER_REGISTRY: isolatedRegistry(
      testRoot,
      NOUS_BASE_URL,
      { environmentOnly: undefined, file: "nous-api-key.secret" },
    ),
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_API_PORT: String(port),
    CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    NOUS_API_KEY: "",
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`http://127.0.0.1:${port}/models`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "responses/nous-deepseek-v4-1-flash-1214",
        input: "hello",
      }),
    });
    assert.equal(response.status, 400, forwarder.testErrors());
    assert.equal(requests.length, 0, "credential metadata failure must not reach the upstream origin");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("API forwarder reports a host-gate failure before provider contact", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "nous-forwarder-reconcile-"));
  const preload = path.join(testRoot, "gate-failure-preload.mjs");
  writeFileSync(preload, "process.env.SystemRoot = \"\";\n", { encoding: "utf8", mode: 0o600 });
  const port = await openPort();
  const forwarder = child("api-forwarder.mjs", {
    MODEL_ROUTER_REGISTRY: isolatedRegistry(testRoot, NOUS_BASE_URL),
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_ROUTER_API_PORT: String(port),
    CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    NOUS_API_KEY: "TEST_NOUS_ENVIRONMENT_ONLY_KEY",
    CODEX_ROUTER_QUIET: "1",
    // The preload changes SystemRoot after Node startup, making the production
    // Windows command builder fail closed before it can spawn or contact a provider.
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  });
  try {
    await waitFor(`http://127.0.0.1:${port}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "responses/nous-deepseek-v4-1-flash-1214",
        input: "hello",
        reasoning: { effort: "max" },
      }),
    });
    assert.equal(response.status, 400, forwarder.testErrors());
    const body = await response.json();
    assert.equal(body.error.type, NOUS_DIRECT_HOST_GATE_ERROR_TYPE);
    assert.equal(body.error.provider_contacted, false);
    assert.equal(body.error.outcome_unknown, false);
    assert.equal(body.error.provider_execution_may_have_completed, false);
    assert.equal(body.error.retryable, false);
    assert.equal(body.error.no_resend, true);
  } finally {
    await stopChild(forwarder);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

const composedBridge = process.env.NOUS_BRIDGE_SOURCE;
const composedPython = process.env.NOUS_PYTHON;
const composedAvailable = Boolean(
  composedBridge &&
  composedPython &&
  existsSync(composedBridge) &&
  existsSync(composedPython),
);

test("Nous Direct dispatch composes with the real provider lease and a provider-free network fixture", {
  skip: !composedAvailable,
}, async (t) => {
  const isolated = mkdtempSync(path.join(os.tmpdir(), "nous-direct-composed-"));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));

  const childEnvironment = { ...process.env };
  for (const name of [
    "NOUS_API_KEY",
    "DEEPSEEK_API_KEY",
    "CODEX_NOUS_ALLOW_USER_ENV_CREDENTIAL",
    "CODEX_NOUS_SERIALIZATION_PROOF",
  ]) {
    delete childEnvironment[name];
  }
  childEnvironment.HOME = isolated;
  childEnvironment.USERPROFILE = isolated;
  childEnvironment.CODEX_HOME = path.join(isolated, ".codex");
  childEnvironment.LOCALAPPDATA = path.join(isolated, "LocalAppData");
  childEnvironment.XDG_CACHE_HOME = path.join(isolated, "Cache");

  const rawEvents = [];
  const leaseArgs = [
    "-I",
    composedBridge,
    "--provider-lease",
    "--provider-lease-timeout",
    "5",
  ];
  const spawnImpl = (_command, _args, options) => {
    const child = spawn(composedPython, leaseArgs, {
      ...options,
      cwd: isolated,
      env: childEnvironment,
    });
    child.stdout.on("data", (chunk) => rawEvents.push(Buffer.from(chunk)));
    return child;
  };

  let observedRequest;
  const gatedFetch = createNousHostGateFetch({
    timeoutMs: process.platform === "win32" ? 30_000 : 5_000,
    spawnImpl,
    fetchImpl: async (url, init) => {
      observedRequest = {
        url,
        body: JSON.parse(init.body),
        signalProvided: Boolean(init.signal),
      };
      return new Response(
        JSON.stringify(completion({ role: "assistant", content: "provider-free composed" })),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const response = await dispatchNousDirect({
    payload: { input: "hello", reasoning: { effort: "max" } },
    model: MODEL,
    provider: PROVIDER,
    credential: "fixture-only-not-a-provider-key",
    baseUrl: NOUS_BASE_URL,
    internalKey: INTERNAL_ROUTER_KEY,
    fetchImpl: gatedFetch,
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.output.find((item) => item.type === "message").content[0].text, "provider-free composed");
  assert.deepEqual(observedRequest, {
    url: `${NOUS_BASE_URL}/chat/completions`,
    body: {
      model: NOUS_UPSTREAM_MODEL,
      messages: [{ role: "user", content: "hello" }],
      stream: false,
      reasoning_effort: "max",
      max_tokens: 131072,
    },
    signalProvided: true,
  });
  const events = Buffer.concat(rawEvents)
    .toString("utf8")
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line));
  assert.deepEqual(events.map((event) => event.event), ["ready", "released"]);
  assert.equal(events[0].schema, "codex-nous-provider-lease-v1");
  assert.equal(events[0].provider, "nous");
  assert.equal(events[0].model, NOUS_UPSTREAM_MODEL);
  assert.equal(events[1].status, 200);
  assert.equal(
    Object.keys(childEnvironment).some((name) =>
      ["NOUS_API_KEY", "DEEPSEEK_API_KEY", "CODEX_NOUS_ALLOW_USER_ENV_CREDENTIAL"].includes(name)),
    false,
  );
});

test("router leaves Nous reasoning intact, flattens namespace tools, and cannot retry an empty turn", async () => {
  const gatewayRequests = [];
  const emptySse = [
    'event: response.created',
    'data: {"type":"response.created","sequence_number":0,"response":{"id":"empty"}}',
    "",
    'event: response.completed',
    'data: {"type":"response.completed","sequence_number":1,"response":{"id":"empty","output":[]}}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ok":true}');
      return;
    }
    gatewayRequests.push(await requestJson(request));
    if (gatewayRequests.length === 2) {
      response.writeHead(429, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "private gateway text" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    response.end(emptySse);
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "nous-router-"));
  const stateDir = path.join(testRoot, "state");
  const port = await openPort();
  const router = child("router.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(port),
    MODEL_ROUTER_API_PORT: String(gateway.port),
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_CALLER_KEY: CALLER_KEY,
    CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    CODEX_ROUTER_SHOW_ALL_MODELS: "1",
    CODEX_ROUTER_EMPTY_COMPLETION_RETRY: "1",
    NOUS_API_KEY: "TEST_NOUS_ENVIRONMENT_ONLY_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const reasoning = {
    type: "reasoning",
    summary: [{ type: "summary_text", text: "EXACT REASONING" }],
  };
  try {
    await waitFor(`${callerBaseUrl(port, CALLER_KEY)}/models`, router);
    const response = await fetch(`${callerBaseUrl(port, CALLER_KEY)}/responses`, {
      method: "POST",
      headers: { Authorization: "Bearer caller-session", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "nous/deepseek/deepseek-v4.1-flash-1214",
        stream: true,
        reasoning: { effort: "max" },
        input: [
          reasoning,
          { type: "function_call", call_id: "call_history", name: "send_message", namespace: "collaboration", arguments: '{"target":"/root"}' },
          { type: "function_call_output", call_id: "call_history", output: "sent" },
          { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
        ],
        tools: [
          {
            type: "namespace",
            name: "collaboration",
            tools: [
              {
                type: "function",
                name: "send_message",
                inputSchema: { type: "object", properties: { target: { type: "string" } } },
              },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200, router.testErrors());
    await response.text();
    assert.equal(gatewayRequests.length, 1, "Nous Direct empty completion was retried");
    assert.deepEqual(gatewayRequests[0].input[0], reasoning);
    assert.equal(gatewayRequests[0].input[1].name, "collaboration__send_message");
    assert.equal(gatewayRequests[0].input[1].namespace, undefined);
    assert.equal(gatewayRequests[0].tools[0].name, "collaboration__send_message");
    assert.deepEqual(gatewayRequests[0].tools[0].parameters, {
      type: "object",
      properties: { target: { type: "string" } },
    });
    const limited = await fetch(callerBaseUrl(port, CALLER_KEY) + "/responses", {
      method: "POST", headers: { Authorization: "Bearer caller-session", "Content-Type": "application/json" },
      body: JSON.stringify({ model: NOUS_MODEL_SLUG, input: "distinct request" }),
    });
    const { error } = await limited.json();
    assert.equal(limited.status, 400);
    assert.equal(error.original_http_status, 429);
    assert.match(error.message, /rate limited/);
    assert.doesNotMatch(error.message, /private/);
    assert.equal(error.no_resend, true);
    assert.equal(error.retryable, false);
    assert.equal(gatewayRequests.length, 2);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("Nous 1214 accepts only its exact canonical completion and retains the hidden predecessor binding", () => {
  const adapted = completionToResponsesBody(
    completion({role: "assistant", content: "ok"}, {model: "deepseek/deepseek-v4.1-flash-20261214"}),
    MODEL.upstreamModel, false, {internalKey: INTERNAL_ROUTER_KEY},
  );
  assert.equal(JSON.parse(adapted.body).model, MODEL.upstreamModel);
  assert.throws(() => completionToResponsesBody(
    completion({role: "assistant", content: "wrong"}, {model: "deepseek/deepseek-v4.1-flash-20260910"}),
    MODEL.upstreamModel, false, {internalKey: INTERNAL_ROUTER_KEY},
  ), /different or missing model identity/);
  const previous = {provider: "nous", slug: "nous/deepseek/deepseek-v4.1-flash", gatewayModel: "nous-deepseek-v4-1-flash", upstreamModel: "deepseek/deepseek-v4.1-flash"};
  assert.doesNotThrow(() => assertNousDirectBinding({provider: PROVIDER, model: previous, baseUrl: NOUS_BASE_URL}));
  assert.throws(() => assertNousDirectBinding({provider: PROVIDER, model: {...previous, upstreamModel: MODEL.upstreamModel}, baseUrl: NOUS_BASE_URL}), /exact DeepSeek/);
});
