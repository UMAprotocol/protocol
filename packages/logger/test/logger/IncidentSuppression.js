const { assert } = require("chai");
const sinon = require("sinon");
const { Firestore, Timestamp } = require("@google-cloud/firestore");
const {
  rules,
  advanceCounter,
  evaluateSuppression,
  FirestoreCounterStore,
} = require("../../dist/logger/IncidentSuppression");
const config = { projectId: "offline-fixture", databaseId: "logger-suppression", service: "uma", policyVersion: 1 };
const examples = {
  acx: [
    { error: "typeerror: FETCH FAILED" },
    { error: "socket ECONNRESET" },
    { error: "could not extract error from response" },
    { message: "Proof generation errored on ZK API side. Requesting again." },
    { "bot-identifier": "production-finalizer", at: "TxUtil#runTransaction" },
  ],
  uma: [
    { message: "Some spoke calls returned errors: spoke1" },
    { error: "Error: Invalid JSON RPC response: foo" },
    { message: "A fatal error occurred in the hub" },
    { "bot-identifier": "polymarket-polygon-notifier" },
    { at: "PolymarketNotifier", error: "Error: GraphQL Error (Code: 520)" },
    { at: "HealthCheckRunner", errorOutputs: ["Invalid JSON-RPC response received"] },
    { at: "HealthCheckRunner", errorOutputs: ["ProviderError: request failed or timed out"] },
    {
      message: "Health check command failed",
      errorOutputs: ["Error: Client network socket disconnected before secure TLS connection was established"],
    },
    { at: "TransportErrorHandler", message: "Error occurred while logging to Slack transport" },
    { at: "PolymarketMonitor", error: "GraphQL Error" },
    { at: "HealthCheckRunner", errorOutputs: ["ProviderError: execution aborted"] },
    { at: "HealthCheckRunner", errorOutputs: ["TransactionExecutionError: Headers Timeout Error"] },
    { at: "HealthCheckRunner", errorOutputs: ["read ECONNRESET"] },
    { message: "Market proposal event not found for proposed market" },
    { incident: { metric: { displayName: "logging/user/uma-bots-metric/all-calls-correctly" } } },
    {
      error:
        "Error: Total timeout of API google.logging.v2.LoggingServiceV2 exceeded 60000 milliseconds before any response was received.",
    },
    {
      error:
        "Error: Transaction was not mined within 750 seconds, please make sure your transaction was properly sent. Be aware that it might still be mined!",
    },
    {
      "bot-identifier": "fx-tunnel-relayer",
      at: "TransportErrorHandler",
      message: "Error occurred during log execution",
    },
  ],
};
const summary = (event) => `error: ${event.at} ⭢ ${event.message}`;

describe("incident.io deterministic suppression", () => {
  for (const [service, fixtures] of Object.entries(examples)) {
    for (const [index, event] of fixtures.entries()) {
      it(`${service} first-match rule ${index + 1} matches the audited event`, () => {
        assert.equal(rules[service].find((rule) => rule.matches(event, summary(event)))?.id, String(index + 1));
      });
    }
    for (const rule of rules[service].filter((rule) => rule.action === "counter")) {
      it(`${service} rule ${rule.id} suppresses through its threshold, then passes without reset`, () => {
        let timestamps = [];
        for (let n = 1; n <= rule.threshold + 3; n++) {
          const state = advanceCounter(timestamps, 10000000 + n, rule);
          assert.equal(state.decision.action, n > rule.threshold ? "pass" : "suppress");
          assert.isAtMost(state.timestamps.length, rule.threshold + 1);
          timestamps = state.timestamps;
        }
        assert.equal(
          advanceCounter(timestamps, 10000000 + rule.threshold + 3 + rule.windowMs, rule).decision.action,
          "suppress"
        );
      });
    }
  }
  it("keeps the audited threshold independent of UMA's incorrect annotation", () => {
    const rule = rules.uma[4];
    assert.equal(rule.threshold, 7);
    assert.equal(advanceCounter(Array(6).fill(99), 100, rule).decision.action, "suppress");
    assert.equal(advanceCounter(Array(7).fill(99), 100, rule).decision.action, "pass");
    assert.include(advanceCounter(Array(7).fill(99), 100, rule).decision.annotation, "more than 8");
  });
  it("uses half-open rolling boundaries, including the current event", () => {
    const rule = rules.uma[5];
    assert.equal(advanceCounter([1], rule.windowMs, rule).decision.action, "pass");
    assert.equal(advanceCounter([1], rule.windowMs + 1, rule).decision.action, "suppress");
  });
  it("distinguishes case-sensitive substrings, case-insensitive contains and exact matches", () => {
    assert.isFalse(rules.uma[0].matches({ message: "some spoke calls returned errors" }, ""));
    assert.isTrue(rules.uma[0].matches({ message: "prefix Some spoke calls returned errors suffix" }, ""));
    assert.isTrue(rules.acx[0].matches({ error: "prefix TYPEERROR: FETCH FAILED suffix" }, ""));
    assert.isTrue(
      rules.uma[17].matches(
        { "bot-identifier": "FX-TUNNEL-RELAYER" },
        "ERROR: RELAYER#RELAYMESSAGE ⭢ FAILED TO SUBMIT PROOF TO ROOT TUNNEL🚨"
      )
    );
    assert.isFalse(rules.uma[17].matches({ "bot-identifier": "prefix fx-tunnel-relayer" }, summary(examples.uma[17])));
    assert.isFalse(rules.uma[17].matches(examples.uma[17], summary(examples.uma[17]) + " extra"));
  });
  it("requires all AND conditions and handles missing/null fields without matching", () => {
    assert.isFalse(rules.uma[5].matches({ errorOutputs: examples.uma[5].errorOutputs }, ""));
    assert.isFalse(rules.acx[4].matches({ "bot-identifier": "finalizer" }, ""));
    for (const event of [{}, { error: 123, message: null, at: {} }, { errorOutputs: [null] }]) {
      for (const list of Object.values(rules)) assert.isFalse(list.some((rule) => rule.matches(event, "")));
    }
  });
  it("matches structured error fields using PCL JSON coercion", () => {
    assert.isTrue(rules.acx[0].matches({ error: { message: "TypeError: fetch failed" } }, ""));
    assert.isTrue(
      rules.uma[5].matches(
        { at: "HealthCheckRunner", errorOutputs: [{ message: "Invalid JSON-RPC response received" }] },
        ""
      )
    );
    assert.isFalse(rules.acx[0].matches({ error: null }, ""));
  });
  it("only counts the first matching rule and passes an unmatched event without storage", async () => {
    const store = { record: sinon.stub().resolves({ action: "suppress", rule: "1", count: 1 }) };
    await evaluateSuppression(
      { ...config, service: "acx" },
      { error: "ECONNRESET TypeError: fetch failed" },
      "",
      "event",
      store
    );
    assert.equal(store.record.firstCall.args[1].id, "1");
    assert.equal(store.record.callCount, 1);
    assert.deepEqual(await evaluateSuppression(config, { error: "unknown issue" }, "", "other", store), {
      action: "pass",
      rule: "default",
    });
    assert.equal(store.record.callCount, 1);
  });
  it("permanent suppressions never call storage; native monitor events cannot page immediately", async () => {
    const store = { record: sinon.stub() };
    assert.equal((await evaluateSuppression(config, examples.uma[3], "", "x", store)).action, "suppress");
    let error;
    try {
      await evaluateSuppression(config, examples.uma[14], "", "x", store);
    } catch (e) {
      error = e;
    }
    assert.include(error.message, "600-second delay");
    assert.isFalse(store.record.called);
  });
  it("refuses corrupted or future counter data", () => {
    for (const value of [undefined, "bad", [NaN], [Infinity], ["1"], [101]])
      assert.throws(() => advanceCounter(value, 100, rules.acx[0]));
  });
});

// Exercise the actual transaction callback with serialized, atomic fake commits.
// This checks our retry/receipt protocol; the Firestore service still requires a
// deployment canary. Never contact ADC or a production database from unit tests.
describe("Firestore suppression transaction", () => {
  let documents, writes, now, mutex;
  beforeEach(() => {
    documents = new Map();
    writes = [];
    now = 10000000;
    mutex = Promise.resolve();
    sinon.stub(Firestore.prototype, "runTransaction").callsFake(function (fn) {
      const run = mutex.then(async () => {
        const staged = [];
        const tx = {
          getAll: async (...refs) =>
            refs.map((ref) => ({
              exists: documents.has(ref.path),
              readTime: Timestamp.fromMillis(now),
              get: (key) => documents.get(ref.path)?.[key],
            })),
          set: (ref, data) => staged.push([ref.path, data]),
          create: (ref, data) => {
            assert.isFalse(documents.has(ref.path));
            staged.push([ref.path, data]);
          },
        };
        const result = await fn(tx);
        // Simulate Firestore rerunning an uncommitted callback after contention.
        staged.length = 0;
        const retry = await fn(tx);
        assert.deepEqual(retry, result);
        for (const [path, data] of staged) {
          documents.set(path, data);
          writes.push(data);
        }
        return retry;
      });
      mutex = run.catch(() => {});
      return run;
    });
  });
  afterEach(() => sinon.restore());
  it("shares counters across clients; retries reuse receipts and do not count twice", async () => {
    const one = new FirestoreCounterStore(),
      two = new FirestoreCounterStore();
    const rule = rules.acx[0],
      acx = { ...config, service: "acx" };
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 ? one : two).record(acx, rule, `event-${i}`))
    );
    assert.equal(results.filter((x) => x.action === "suppress").length, 1);
    assert.equal(results.filter((x) => x.action === "pass").length, 7);
    assert.deepEqual(await two.record(acx, rule, "event-0"), results[0]);
    assert.equal(documents.size, 9); // 8 receipts and one service/rule counter.
    assert.lengthOf(documents.get("counters/acx-v1-1").timestamps, 2);
    assert.equal((await one.record(config, rules.uma[0], "event-0")).action, "suppress");
  });
  it("uses server time, expires windows and stores only bounded numeric state/decision receipts", async () => {
    const store = new FirestoreCounterStore();
    await store.record(config, rules.uma[0], "secret-occurrence");
    now += 3600000;
    assert.equal((await store.record(config, rules.uma[0], "new")).action, "suppress");
    assert.notInclude(JSON.stringify(writes), "secret-occurrence");
    assert.deepEqual(Object.keys(documents.get("counters/uma-v1-1")), ["timestamps"]);
    const receipt = [...documents.entries()].find(([key]) => key.startsWith("receipts/"))[1];
    assert.equal(receipt.expiresAt.toMillis(), 10000000 + 7 * 86400000);
  });
  it("sanitizes store errors and never treats them as permission to page", async () => {
    Firestore.prototype.runTransaction.rejects(new Error("credential secret-marker"));
    let error;
    try {
      await new FirestoreCounterStore().record(config, rules.uma[0], "x");
    } catch (e) {
      error = e;
    }
    assert.include(error.message, "page withheld");
    assert.notInclude(error.message, "secret-marker");
  });
  it("bounds the decision wait even if the SDK does not settle", async () => {
    const clock = sinon.useFakeTimers();
    Firestore.prototype.runTransaction.returns(new Promise(() => {}));
    const result = new FirestoreCounterStore().record(config, rules.uma[0], "x").catch((e) => e);
    await clock.tickAsync(10000);
    assert.include((await result).message, "page withheld");
  });
});
