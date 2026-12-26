import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  InMemoryCredentialStore,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import braidExtension from "../index.js";
import { input, response } from "./helpers.js";
import { parseDuration } from "../drain.js";

// Each run cold-starts the Pi CLI. Test files run in parallel, and a loaded
// Windows runner can take well over 10s per run, so keep generous headroom.
const CLI_TIMEOUT_MS = 60_000;
const CLI_TEST_TIMEOUT_MS = 90_000;

const paused = {
  goal: "Hold a draft for review",
  nodes: [
    { type: "execute" as const, id: "a", prompt: "draft", pauseAfter: true },
    { type: "execute" as const, id: "b", prompt: "finish" },
  ],
  edges: [{ from: "a", to: "b" }],
};

/**
 * Each parent step reads the latest context message and returns the assistant
 * content. Failed steps and unused or extra steps are recorded in failures.log,
 * because Pi would otherwise only see them as model errors.
 */
type Scenario = {
  graph: object;
  workerDelayMs: number;
  parent: string[];
};

const scenarios: Record<string, Scenario> = {
  // The parent ends its turn after submitting; the reminder resumes it.
  async: {
    graph: input,
    workerDelayMs: 200,
    parent: [
      `return launch();`,
      `assert.match(last(), /Braid runs asynchronously/); return say("Waiting for the Braid reminder.");`,
      `assert.match(last(), /Braid job job-1 finished with status completed/); return say("DRAIN DONE");`,
    ],
  },
  // Ending turns with only a paused execution left warns once, then cancels.
  stall: {
    graph: paused,
    workerDelayMs: 50,
    parent: [
      `return launch();`,
      `return say("Waiting.");`,
      `assert.match(last(), /node "a" execution .* finished with status completed.*paused/s); return say("Not resuming yet.");`,
      `assert.match(last(), /cannot end while Braid jobs are outstanding.*job-1 is waiting on paused executions/s); return say("Still not resuming.");`,
      `assert.match(last(), /Braid job job-1 finished with status cancelled/); return say("GAVE UP");`,
    ],
  },
  // The stall warning carries what the parent needs to resume.
  resume: {
    graph: paused,
    workerDelayMs: 50,
    parent: [
      `return launch();`,
      `return say("Waiting.");`,
      `return say("Not resuming yet.");`,
      `const [, ids, revision] = /paused executions (\\[[^\\]]*\\]) at revision (\\d+)/.exec(last());
       return call("braid_resume", { jobId: "job-1", executionIds: JSON.parse(ids), expectedRevision: Number(revision) });`,
      `assert.doesNotMatch(last(), /"isError":true/, last()); return say("Resumed.");`,
      `assert.match(last(), /Braid job job-1 finished with status completed/); return say("RESUMED DONE");`,
    ],
  },
  // A job the parent paused and never resumed is stalled too: warn once, then cancel.
  pausedJob: {
    graph: { ...paused, nodes: paused.nodes.map(({ pauseAfter: _pauseAfter, ...node }) => node) },
    workerDelayMs: 300,
    parent: [
      `return launch();`,
      `assert.match(last(), /Braid runs asynchronously/); return call("braid_pause", { jobId: "job-1" });`,
      `assert.match(last(), /paused: no new executions start/); return say("Paused for now.");`,
      `assert.match(last(), /cannot end while Braid jobs are outstanding.*job-1 is waiting on its job pause/s); return say("Still paused.");`,
      `assert.match(last(), /Braid job job-1 finished with status cancelled/); return say("GAVE UP PAUSED");`,
    ],
  },
  // The run budget cancels a job that would otherwise keep the run open.
  timeout: {
    graph: input,
    workerDelayMs: 60_000,
    parent: [
      `return launch();`,
      `return say("Waiting.");`,
      `assert.match(last(), /Braid job job-1 finished with status cancelled/); return say("TIMED OUT");`,
    ],
  },
  // Pi rejects the command line before the parent is ever called.
  rejected: {
    graph: input,
    workerDelayMs: 0,
    parent: [],
  },
  // braid_finish records a failure, which the run reports once it drains.
  finishFailure: {
    graph: input,
    workerDelayMs: 200,
    parent: [
      `assert.ok(tools().includes("braid_finish")); return launch();`,
      `return say("Waiting.");`,
      `assert.match(last(), /Braid job job-1 finished with status completed/);
       return call("braid_finish", { status: "failure", summary: "Review found 2 blocking issues." });`,
      `assert.match(last(), /Recorded failure\\. End your turn/); return say("REPORTED FAILURE");`,
    ],
  },
  // A success reported while a job is outstanding keeps the run open for its reminder.
  finishSuccess: {
    graph: input,
    workerDelayMs: 200,
    parent: [
      `return launch();`,
      `return call("braid_finish", { status: "success", summary: "Submitted the review." });`,
      `assert.match(last(), /Recorded success\\. 1 Braid job\\(s\\) are still outstanding, and this call does not end your turn or the run\\. To wait for them, end your turn \\(reply without calling a tool\\)/); return say("Waiting.");`,
      `assert.match(last(), /Braid job job-1 finished with status completed/); return say("REPORTED SUCCESS");`,
    ],
  },
  // A reported success cannot mask the failure of a forced cancellation.
  finishAfterTimeout: {
    graph: input,
    workerDelayMs: 60_000,
    parent: [
      `return launch();`,
      `return say("Waiting.");`,
      `assert.match(last(), /Braid job job-1 finished with status cancelled/);
       return call("braid_finish", { status: "success", summary: "Nothing to report." });`,
      `return say("CLAIMED SUCCESS");`,
    ],
  },
};

async function runPi(name: string, mode: "text" | "json", flags: string[] = []) {
  const scenario = scenarios[name]!;
  const cwd = await mkdtemp(join(tmpdir(), "braid-drain-cli-"));
  const provider = join(cwd, "provider.mjs");
  await writeFile(provider, `
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
const steps = [${scenario.parent.map(body => `(last, say, call, launch, tools) => { ${body} }`).join(",\n")}];
const failures = ${JSON.stringify(join(cwd, "failures.log"))};
export default function (pi) {
  let parentCalls = 0;
  process.on("exit", () => {
    if (parentCalls !== steps.length) appendFileSync(failures, "parent called " + parentCalls + " of " + steps.length + " times\\n");
  });
  pi.registerProvider("braid-offline", {
    api: "openai-completions", apiKey: "offline-test", baseUrl: "https://offline.invalid",
    models: [{ id: "fixture", name: "Offline", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const message = { ...${JSON.stringify(response())}, api: model.api, provider: model.provider, model: model.id };
      void (async () => {
        try {
          const prompt = getCurrentSystemPrompt(context.messages);
          if (prompt.includes("You are an isolated Braid worker")) {
            await setTimeout(${scenario.workerDelayMs}, undefined, { signal: options?.signal });
            message.content = [{ type: "text", text: "CI worker result" }];
          } else {
            assert.match(prompt, /This is a single-shot run/);
            const step = steps[parentCalls++];
            assert.ok(step, "unexpected parent call " + parentCalls);
            const latest = context.messages.at(-1);
            const last = () => typeof latest.content === "string" ? latest.content
              : latest.content.map(part => part.text ?? JSON.stringify(part)).join("\\n");
            const say = text => [{ type: "text", text }];
            const call = (name, args) => {
              message.stopReason = "toolUse";
              return [{ type: "toolCall", id: "call-" + parentCalls, name, arguments: args }];
            };
            const tools = () => getCurrentTools(context.messages).map(tool => tool.name);
            message.content = step(last, say, call, () => call("braid", ${JSON.stringify(scenario.graph)}), tools);
          }
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: message.stopReason, message });
        } catch (error) {
          if (!options?.signal?.aborted) appendFileSync(failures, "parent step " + parentCalls + ": " + String(error) + "\\n");
          message.stopReason = options?.signal?.aborted ? "aborted" : "error";
          message.errorMessage = String(error);
          stream.push({ type: "error", reason: message.stopReason, error: message });
        }
        stream.end();
      })();
      return stream;
    },
  });
}
`);
  const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
  const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
  const invocation = promisify(execFile)(process.execPath, [cli,
    "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
    "-e", extension, "-e", provider, "--provider", "braid-offline", "--model", "fixture",
    ...flags, "--mode", mode, "-p", "Run Braid and summarize its result.",
  ], { cwd, env: { ...process.env, PI_CODING_AGENT_DIR: join(cwd, "agent") }, timeout: CLI_TIMEOUT_MS, maxBuffer: 1_000_000 });
  invocation.child.stdin?.end();
  try {
    const result = await invocation.then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: { code: unknown; stdout: string; stderr: string }) => {
      if (typeof error.code !== "number") throw error;
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    });
    const failures = await readFile(join(cwd, "failures.log"), "utf8").catch(() => "");
    assert.equal(failures, "", `${failures}\n${result.stderr}`);
    return result;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

for (const mode of ["text", "json"] as const) {
  test(`Pi CLI ${mode} print mode stays open for background Braid jobs and their reminders`, { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
    const { code, stdout, stderr } = await runPi("async", mode);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /DRAIN DONE/);
    if (mode === "json") {
      const events = stdout.trim().split("\n").map(line => JSON.parse(line));
      assert.ok(events.some(event => event.type === "message_start" && event.message.customType === "braid-completed"));
    }
  });
}

test("Pi CLI print mode warns once about paused executions, then cancels them and exits 1", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("stall", "text");
  assert.equal(code, 1, stderr);
  assert.match(stdout, /GAVE UP/);
  assert.match(stderr, /Braid: paused work was never resumed; cancelled job-1/);
});

test("Pi CLI print mode continues normally when the parent resumes after the stall warning", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("resume", "text");
  assert.equal(code, 0, stderr);
  assert.match(stdout, /RESUMED DONE/);
});

test("Pi CLI print mode treats a paused job as stalled instead of waiting forever", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("pausedJob", "text");
  assert.equal(code, 1, stderr);
  assert.match(stdout, /GAVE UP PAUSED/);
  assert.match(stderr, /Braid: paused work was never resumed; cancelled job-1/);
});

test("--braid-timeout cancels outstanding jobs, lets the parent report, and exits 1", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("timeout", "text", ["--braid-timeout", "300ms"]);
  assert.equal(code, 1, stderr);
  assert.match(stdout, /TIMED OUT/);
  assert.match(stderr, /Braid: --braid-timeout expired; cancelled outstanding Braid jobs/);
});

test("Pi rejects the removed --braid-ci-timeout flag", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stderr } = await runPi("rejected", "text", ["--braid-ci-timeout", "300ms"]);
  assert.notEqual(code, 0, stderr);
  assert.match(stderr, /Unknown option: --braid-ci-timeout/);
});

test("braid_finish with failure exits 1 and reports the summary in JSON output", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("finishFailure", "json");
  assert.equal(code, 1, stderr);
  assert.match(stderr, /Braid: run reported failure: Review found 2 blocking issues\./);
  const events = stdout.trim().split("\n").map(line => JSON.parse(line));
  const finish = events.filter(event => event.type === "entry_appended" && event.entry.customType === "braid-finish");
  assert.deepEqual(finish.map(event => event.entry.data), [
    { status: "failure", summary: "Review found 2 blocking issues.", forcedFailures: [] },
  ]);
  assert.ok(events.some(event => event.type === "tool_execution_end" && event.toolName === "braid_finish" &&
    event.result.details.status === "failure"));
});

test("braid_finish with success keeps the run open for outstanding jobs and exits 0", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("finishSuccess", "text");
  assert.equal(code, 0, stderr);
  assert.equal(stdout, "REPORTED SUCCESS\n");
  assert.doesNotMatch(stderr, /Braid:/);
});

test("braid_finish success does not mask a --braid-timeout cancellation", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
  const { code, stdout, stderr } = await runPi("finishAfterTimeout", "json", ["--braid-timeout", "300ms"]);
  assert.equal(code, 1, stderr);
  assert.match(stdout, /CLAIMED SUCCESS/);
  assert.match(stderr, /Braid: --braid-timeout expired; cancelled outstanding Braid jobs/);
  const finish = stdout.trim().split("\n").map(line => JSON.parse(line))
    .find(event => event.type === "entry_appended" && event.entry.customType === "braid-finish");
  assert.deepEqual(finish?.entry.data, {
    status: "success", summary: "Nothing to report.",
    forcedFailures: ["--braid-timeout expired; cancelled outstanding Braid jobs"],
  });
});

test("--braid-timeout accepts milliseconds and s/m/h suffixes", () => {
  assert.equal(parseDuration("250"), 250);
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("1.5m"), 90_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  for (const value of ["", "0", "-5s", "5d", "soon", "1e3"]) assert.throws(() => parseDuration(value), /Invalid --braid-timeout/);
});

type ParentStep = (call: number, last: string, prompt: string) => AssistantMessage["content"];

/** An in-process session whose parent model answers each call with `parent`. */
async function sdkSession(t: TestContext, options: {
  workerDelayMs: number; mode?: "rpc" | "tui"; parent: ParentStep; truncateAt?: number;
}) {
  const cwd = await mkdtemp(join(tmpdir(), "braid-drain-sdk-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(cwd, "models-cache.json"), allowModelNetwork: false, refreshOnCreate: false,
  });
  let parentCalls = 0;
  const failures: string[] = [];
  modelRuntime.registerProvider("braid-offline", {
    api: "openai-completions", apiKey: "offline-test-key", baseUrl: "https://offline.invalid",
    models: [{ id: "fixture", name: "Offline", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { ...response(), api: model.api, provider: model.provider, model: model.id };
      void (async () => {
        const prompt = getCurrentSystemPrompt(context.messages);
        if (prompt.includes("You are an isolated Braid worker")) {
          await new Promise(resolve => setTimeout(resolve, options.workerDelayMs));
        } else {
          const latest = context.messages.at(-1)!;
          const last = typeof latest.content === "string" ? latest.content
            : latest.content.map(part => "text" in part ? part.text : JSON.stringify(part)).join("\n");
          try {
            message.content = options.parent(++parentCalls, last, prompt);
          } catch (error) {
            failures.push(`parent call ${parentCalls}: ${String(error)}`);
            message.content = [{ type: "text", text: "Step failed." }];
          }
          if (message.content.some(part => part.type === "toolCall")) message.stopReason = "toolUse";
          else if (parentCalls === options.truncateAt) message.stopReason = "length";
        }
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse" | "length", message });
        stream.end();
      })();
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const settles: boolean[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: join(cwd, "agent"), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [braidExtension, pi => { pi.on("agent_settled", event => { settles.push(event.aborted); }); }],
  });
  await resourceLoader.reload();
  const model = modelRuntime.getModel("braid-offline", "fixture");
  assert.ok(model);
  const { session } = await createAgentSession({
    cwd, agentDir: join(cwd, "agent"), modelRuntime, model, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), noTools: "builtin",
  });
  t.after(() => session.dispose());
  await session.bindExtensions(options.mode ? { mode: options.mode } : {});
  return {
    session,
    parentCalls: () => parentCalls,
    settled: () => settles.length,
    /** Whether each settled run was aborted, in order. */
    settles,
    failures,
    reminders: (customType: string) => session.messages.filter(message => message.role === "custom" && message.customType === customType).length,
  };
}

const launch = (graph: typeof input | typeof paused = input): AssistantMessage["content"] => [{ type: "toolCall", id: "launch", name: "braid", arguments: graph }];
const say = (text: string): AssistantMessage["content"] => [{ type: "text", text }];

async function until(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition not reached in time");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("SDK sessions in Pi's default print mode return from prompt only after jobs and reminders drain", { timeout: 15_000 }, async (t) => {
  const sdk = await sdkSession(t, {
    workerDelayMs: 100,
    parent: call => call === 1 ? launch() : say(call === 2 ? "Waiting." : "Reported."),
  });
  await sdk.session.prompt("Run one Braid background job.");
  assert.deepEqual(sdk.failures, []);
  assert.equal(sdk.parentCalls(), 3);
  assert.equal(sdk.settled(), 1);
  assert.equal(sdk.reminders("braid-completed"), 1);
});

test("RPC sessions settle only after running jobs finish, and answer steered messages meanwhile", { timeout: 15_000 }, async (t) => {
  let completedBeforeSteer: number | undefined;
  const sdk: Awaited<ReturnType<typeof sdkSession>> = await sdkSession(t, {
    workerDelayMs: 1_500,
    mode: "rpc",
    parent: (call, last, prompt) => {
      if (call === 1) {
        assert.match(prompt, /This run stays open while Braid jobs are running/);
        assert.doesNotMatch(prompt, /single-shot/);
        return launch();
      }
      if (call === 2) return say("Waiting.");
      if (call === 3) {
        assert.match(last, /Any news\?/);
        completedBeforeSteer = sdk.reminders("braid-completed");
        return say("Still running.");
      }
      assert.match(last, /Braid job job-1 finished with status completed/);
      return say("Done.");
    },
  });
  const run = sdk.session.prompt("Run one Braid background job.");
  await until(() => sdk.parentCalls() >= 2);
  await sdk.session.steer("Any news?");
  await run;
  assert.deepEqual(sdk.failures, []);
  assert.equal(completedBeforeSteer, 0);
  assert.equal(sdk.parentCalls(), 4);
  assert.equal(sdk.settled(), 1);
  assert.equal(sdk.reminders("braid-completed"), 1);
});

test("Abort ends an RPC session's wait at once; the run settles as aborted and the job keeps running", { timeout: 15_000 }, async (t) => {
  const sdk = await sdkSession(t, {
    workerDelayMs: 1_500,
    mode: "rpc",
    parent: (call, last) => {
      if (call === 1) return launch();
      if (call === 2) return say("Waiting.");
      assert.match(last, /Braid job job-1 finished with status completed/);
      return say("Done.");
    },
  });
  const run = sdk.session.prompt("Run one Braid background job.");
  await until(() => sdk.parentCalls() >= 2);
  await new Promise(resolve => setTimeout(resolve, 100));
  const started = Date.now();
  await sdk.session.abort();
  await run;
  assert.ok(Date.now() - started < 1_000, `abort took ${Date.now() - started} ms`);
  assert.deepEqual(sdk.settles, [true]);
  assert.equal(sdk.reminders("braid-completed"), 0);
  // The job was not cancelled: its reminder starts a new run once it finishes.
  await until(() => sdk.settled() === 2);
  assert.deepEqual(sdk.failures, []);
  assert.deepEqual(sdk.settles, [true, false]);
  assert.equal(sdk.parentCalls(), 3);
});

test("RPC sessions settle when only paused work remains, without cancelling it", { timeout: 15_000 }, async (t) => {
  const sdk = await sdkSession(t, {
    workerDelayMs: 50,
    mode: "rpc",
    parent: (call, last) => {
      if (call === 1) return launch(paused);
      if (call === 2) return say("Waiting.");
      assert.match(last, /node "a" execution .* finished with status completed.*paused/s);
      return say("Leaving it paused.");
    },
  });
  await sdk.session.prompt("Run a Braid job that pauses.");
  assert.deepEqual(sdk.failures, []);
  assert.equal(sdk.parentCalls(), 3);
  assert.equal(sdk.settled(), 1);
  assert.equal(sdk.reminders("braid-completed"), 0);
});

test("RPC hosts can hold paused work across a steered message until abort", { timeout: 15_000 }, async (t) => {
  let guidance = "";
  const sdk = await sdkSession(t, {
    workerDelayMs: 50,
    mode: "rpc",
    truncateAt: 4, // A truncated final response must still have an abortable wait.
    parent: (call, last, prompt) => {
      if (call === 1) {
        guidance = prompt;
        return launch(paused);
      }
      if (call === 2) return say("Waiting.");
      if (call === 3) {
        assert.match(last, /node "a" execution .* finished with status completed.*paused/s);
        return say("Waiting for review.");
      }
      assert.match(last, /Keep it paused/);
      return say("Still paused.");
    },
  });
  sdk.session.extensionRunner.setFlagValue("braid-paused", "hold");
  const run = sdk.session.prompt("Run a Braid job that pauses.");
  await until(() => sdk.parentCalls() >= 3 || sdk.settled() > 0);
  assert.equal(sdk.settled(), 0);
  await sdk.session.steer("Keep it paused.");
  await until(() => sdk.parentCalls() >= 4);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sdk.settled(), 0);
  await sdk.session.abort();
  await run;
  assert.match(guidance, /Paused work keeps this run open/);
  assert.deepEqual(sdk.failures, []);
  assert.deepEqual(sdk.settles, [true]);
  assert.equal(sdk.reminders("braid-completed"), 0);
});

test("TUI sessions settle while jobs run, and reminders start new runs", { timeout: 15_000 }, async (t) => {
  const sdk = await sdkSession(t, {
    workerDelayMs: 300,
    mode: "tui",
    parent: (call, last, prompt) => {
      if (call === 1) {
        assert.doesNotMatch(prompt, /This run stays open/);
        return launch();
      }
      if (call === 2) return say("Waiting.");
      assert.match(last, /Braid job job-1 finished with status completed/);
      return say("Done.");
    },
  });
  await sdk.session.prompt("Run one Braid background job.");
  assert.equal(sdk.parentCalls(), 2);
  assert.equal(sdk.settled(), 1);
  await until(() => sdk.settled() === 2);
  assert.deepEqual(sdk.failures, []);
  assert.equal(sdk.parentCalls(), 3);
});
