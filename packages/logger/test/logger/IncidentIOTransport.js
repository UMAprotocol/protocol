const { assert } = require("chai");
const sinon = require("sinon");
const axios = require("axios");
const winston = require("winston");
const {
  IncidentIOTransport,
  createConfig,
  pagingUrgency,
  retryDelay,
} = require("../../dist/logger/IncidentIOTransport");
const { createTransports } = require("../../dist/logger/Transports");
const { PagerDutyV2Transport } = require("../../dist/logger/PagerDutyV2Transport");
const { waitForLogger } = require("../../dist/logger/Logger");
const destination = { url: "https://api.incident.io/v2/alert_events/http/fixture", token: "fixture", urgency: "high" };
const info = { level: "error", at: "Bot", message: "failed", "bot-identifier": "prod-relayer" };
const send = async (transport, event) => {
  let emittedError;
  const onError = (error) => (emittedError = error);
  transport.once("error", onError);
  await new Promise((resolve) => transport.log(event, resolve));
  await transport.flush();
  transport.removeListener("error", onError);
  return emittedError;
};
const accept = async (_url, body) => ({
  status: 202,
  data: { status: "accepted", deduplication_key: body.deduplication_key },
});

describe("IncidentIOTransport", function () {
  afterEach(() => sinon.restore());
  it("adds an independent transport without removing PagerDuty", function () {
    // createTransports suppresses external transports only when argv contains
    // a bare 'test'; mocha receives paths, matching the repository test command.
    const transports = createTransports({
      createConsoleTransport: false,
      pagerDutyV2Config: { integrationKey: "fixture" },
      incidentIOConfig: { destination },
    });
    assert.equal(transports.filter((x) => x instanceof PagerDutyV2Transport).length, 1);
    assert.equal(transports.filter((x) => x instanceof IncidentIOTransport).length, 1);
    assert.equal(transports.find((x) => x instanceof IncidentIOTransport).level, "warn");
  });
  it("keeps PagerDuty when incident.io configuration is invalid", function () {
    const consoleError = sinon.stub(console, "error");
    const transports = createTransports({
      createConsoleTransport: false,
      pagerDutyV2Config: { integrationKey: "fixture" },
      incidentIOConfig: { destination: { ...destination, url: "https://example.test/secret", token: "secret" } },
    });
    assert.equal(transports.filter((x) => x instanceof PagerDutyV2Transport).length, 1);
    assert.equal(transports.filter((x) => x instanceof IncidentIOTransport).length, 0);
    sinon.assert.calledOnceWithExactly(consoleError, "Invalid INCIDENT_IO_CONFIG; incident.io transport disabled");
    assert.notInclude(JSON.stringify(consoleError.firstCall.args), "secret");
  });
  it("keeps PagerDuty when INCIDENT_IO_CONFIG is malformed JSON", function () {
    const original = process.env.INCIDENT_IO_CONFIG;
    const consoleError = sinon.stub(console, "error");
    process.env.INCIDENT_IO_CONFIG = "{not-json";
    try {
      const transports = createTransports({
        createConsoleTransport: false,
        pagerDutyV2Config: { integrationKey: "fixture" },
      });
      assert.equal(transports.filter((x) => x instanceof PagerDutyV2Transport).length, 1);
      assert.equal(transports.filter((x) => x instanceof IncidentIOTransport).length, 0);
      sinon.assert.calledOnceWithExactly(consoleError, "Invalid INCIDENT_IO_CONFIG; incident.io transport disabled");
    } finally {
      if (original === undefined) delete process.env.INCIDENT_IO_CONFIG;
      else process.env.INCIDENT_IO_CONFIG = original;
    }
  });
  it("keeps one key across retries and does not mutate the log event", async function () {
    const post = sinon.stub(axios, "post");
    post.onFirstCall().rejects(new Error("network failure"));
    post.callsFake(accept);
    const transport = new IncidentIOTransport({}, createConfig({ destination }));
    assert.isUndefined(await send(transport, info));
    assert.equal(post.callCount, 2);
    assert.equal(post.firstCall.args[1].deduplication_key, post.secondCall.args[1].deduplication_key);
    assert.deepEqual(info, { level: "error", at: "Bot", message: "failed", "bot-identifier": "prod-relayer" });
    assert.equal(post.secondCall.args[1].metadata.paging_urgency, "high");
    assert.isTrue(transport.isFlushed);
  });
  it("keeps unrelated occurrences separate, and honors scoped producer keys", async function () {
    const post = sinon.stub(axios, "post").callsFake(accept);
    const transport = new IncidentIOTransport({}, createConfig({ destination }));
    for (const event of [
      info,
      info,
      { ...info, incidentDeduplicationKey: "same" },
      { ...info, incidentDeduplicationKey: "same" },
      { ...info, "bot-identifier": "another", incidentDeduplicationKey: "same" },
    ])
      await send(transport, event);
    assert.notEqual(post.getCall(0).args[1].deduplication_key, post.getCall(1).args[1].deduplication_key);
    assert.equal(post.getCall(2).args[1].deduplication_key, post.getCall(3).args[1].deduplication_key);
    assert.notEqual(post.getCall(3).args[1].deduplication_key, post.getCall(4).args[1].deduplication_key);
  });
  it("sends warnings only to severity-based destinations", async function () {
    const post = sinon.stub(axios, "post").callsFake(accept);
    const severityBased = { ...destination, urgency: "severity_based" };
    const supportHours = {
      ...severityBased,
      supportHours: { timeZone: "America/New_York", startHour: 2, endHour: 18 },
    };
    const transport = new IncidentIOTransport(
      { level: "warn" },
      createConfig({ destination: severityBased, customServices: { fixed: destination, supportHours } })
    );
    await send(transport, { ...info, level: "warn" });
    await send(transport, { ...info, level: "info" });
    await send(transport, { ...info, level: "debug" });
    await send(transport, { ...info, level: "warn", notificationPath: "fixed" });
    await send(transport, { ...info, level: "warn", notificationPath: "supportHours" });
    await send(transport, { ...info, notificationPath: "fixed" });
    assert.equal(post.callCount, 2);
    assert.equal(post.firstCall.args[1].metadata.paging_urgency, "low");
    assert.equal(post.secondCall.args[1].metadata.paging_urgency, "high");
  });
  it("normalizes incident markdown without mutating the shared log event", async function () {
    const post = sinon.stub(axios, "post").callsFake(accept);
    const event = { ...info, mrkdwn: "See <https://example.test/path|the runbook>" };
    const transport = new IncidentIOTransport({}, createConfig({ destination }));
    await send(transport, event);
    await send(transport, { ...info, mrkdwn: "See https://example.test/path" });
    assert.equal(post.firstCall.args[1].description, "See https://example.test/path");
    assert.equal(post.firstCall.args[1].metadata.mrkdwn, "See https://example.test/path");
    assert.equal(post.secondCall.args[1].metadata.mrkdwn, post.firstCall.args[1].metadata.mrkdwn);
    assert.equal(event.mrkdwn, "See <https://example.test/path|the runbook>");
  });
  it("routes notification paths and redacts delivery failures", async function () {
    const post = sinon.stub(axios, "post").resolves({ status: 401, data: { message: "secret URL and token" } });
    const other = { ...destination, url: "https://api.incident.io/v2/alert_events/http/other" };
    const transport = new IncidentIOTransport({}, createConfig({ destination, customServices: { custom: other } }));
    const error = await send(transport, { ...info, notificationPath: "custom" });
    assert.equal(post.callCount, 1);
    assert.equal(post.firstCall.args[0], other.url);
    assert.notInclude(JSON.stringify(error), "secret URL and token");
    assert.include(error.originalError.message, "401");
    assert.isTrue(transport.isFlushed);
  });
  it("continues draining later Winston messages after a delivery failure", async function () {
    const post = sinon.stub(axios, "post");
    post.onFirstCall().resolves({ status: 401, data: { message: "rejected" } });
    post.callsFake(accept);
    const transport = new IncidentIOTransport({ level: "warn" }, createConfig({ destination }));
    const logger = winston.createLogger({ transports: [transport] });
    const errors = [];
    logger.on("error", (error) => errors.push(error));
    logger.error({ ...info, message: "first" });
    logger.error({ ...info, message: "second" });
    logger.error({ ...info, message: "third" });
    await transport.flush();
    assert.equal(post.callCount, 3);
    assert.lengthOf(errors, 1);
    assert.isTrue(transport.isFlushed);
    logger.close();
  });
  it("waits for Retry-After before retrying a 429", async function () {
    const clock = sinon.useFakeTimers();
    const post = sinon.stub(axios, "post");
    post.onFirstCall().resolves({ status: 429, headers: { "retry-after": "7" } });
    post.callsFake(accept);
    const result = send(new IncidentIOTransport({}, createConfig({ destination })), info);
    await clock.tickAsync(6999);
    assert.equal(post.callCount, 1);
    await clock.tickAsync(1);
    assert.isUndefined(await result);
    assert.equal(post.callCount, 2);
  });
  it("uses waitForLogger's mandatory window to finish Retry-After delivery", async function () {
    const clock = sinon.useFakeTimers();
    const post = sinon.stub(axios, "post");
    post.onFirstCall().resolves({ status: 429, headers: { "retry-after": "7" } });
    post.callsFake(accept);
    const transport = new IncidentIOTransport({ level: "warn" }, createConfig({ destination }));
    const logger = winston.createLogger({ transports: [transport] });
    logger.flushTimeout = 0;
    logger.mandatoryFlushTimeout = 10;
    logger.error(info);
    let finished = false;
    const waiting = waitForLogger(logger).then(() => (finished = true));
    await clock.tickAsync(6999);
    assert.isFalse(finished);
    assert.equal(post.callCount, 1);
    await clock.tickAsync(51);
    await waiting;
    assert.equal(post.callCount, 2);
    assert.isTrue(transport.isFlushed);
    logger.close();
  });
  it("caps Retry-After at 30s and backs off exponentially without it", function () {
    assert.equal(retryDelay("120", 1), 30);
    assert.equal(retryDelay(undefined, 1), 0.25);
    assert.equal(retryDelay("Fri, 06 Nov 2026 15:00:00 GMT", 2), 0.5);
  });
  it("rejects destinations outside the authenticated native HTTP endpoint", function () {
    assert.throws(() => createConfig({ destination: { ...destination, url: "https://example.org" } }));
  });
});

describe("incident.io support-hours parity", function () {
  it("preserves Indexer daily 02:00-18:00 Eastern boundaries across DST", function () {
    const config = { ...destination, supportHours: { timeZone: "America/New_York", startHour: 2, endHour: 18 } };
    for (const [at, expected] of [
      ["2026-01-15T06:59:59Z", "low"],
      ["2026-01-15T07:00:00Z", "high"],
      ["2026-01-15T23:00:00Z", "low"],
      ["2026-07-15T05:59:59Z", "low"],
      ["2026-07-15T06:00:00Z", "high"],
      ["2026-07-15T22:00:00Z", "low"],
      ["2026-03-08T07:00:00Z", "high"],
      ["2026-11-01T06:30:00Z", "low"],
      ["2026-11-01T07:00:00Z", "high"],
    ]) {
      assert.equal(pagingUrgency(config, "error", new Date(at)), expected, at);
    }
  });
});

describe("IncidentIOTransport suppression integration", () => {
  const suppression = {
    projectId: "offline-fixture",
    databaseId: "logger-suppression",
    service: "acx",
    policyVersion: 1,
  };
  afterEach(() => sinon.restore());
  it("withholds a suppressed event and leaves its PD data unchanged", async () => {
    const post = sinon.stub(axios, "post");
    const event = { ...info, error: "TypeError: fetch failed" },
      before = { ...event };
    const store = { record: sinon.stub().resolves({ action: "suppress", rule: "1", count: 1 }) };
    const transport = new IncidentIOTransport(
      {},
      createConfig({ destination: { ...destination, suppression } }),
      store
    );
    assert.isUndefined(await send(transport, event));
    assert.isFalse(post.called);
    assert.deepEqual(event, before);
    assert.isTrue(transport.isFlushed);
  });
  it("counts once per occurrence, independently of repeated incident keys and HTTP retries", async () => {
    const post = sinon.stub(axios, "post");
    post.onFirstCall().rejects(new Error("network error"));
    post.callsFake(accept);
    const store = { record: sinon.stub().resolves({ action: "pass", rule: "1", count: 2 }) };
    const transport = new IncidentIOTransport(
      {},
      createConfig({ destination: { ...destination, suppression } }),
      store
    );
    const event = { ...info, error: "TypeError: fetch failed", incidentDeduplicationKey: "shared-incident" };
    assert.isUndefined(await send(transport, event));
    assert.isUndefined(await send(transport, event));
    assert.equal(post.callCount, 3);
    assert.equal(store.record.callCount, 2);
    assert.notEqual(store.record.firstCall.args[2], store.record.secondCall.args[2]);
    assert.equal(post.firstCall.args[1].deduplication_key, post.thirdCall.args[1].deduplication_key);
    assert.deepEqual(post.thirdCall.args[1].metadata.paging_suppression, {
      policyVersion: 1,
      service: "acx",
      action: "pass",
      rule: "1",
      count: 2,
    });
  });
  it("does not apply ACX suppression to an explicitly mapped destination without that policy", async () => {
    const post = sinon.stub(axios, "post").callsFake(accept);
    const store = { record: sinon.stub() };
    const transport = new IncidentIOTransport(
      {},
      createConfig({ destination: { ...destination, suppression }, customServices: { other: destination } }),
      store
    );
    await send(transport, { ...info, error: "TypeError: fetch failed", notificationPath: "other" });
    assert.isFalse(store.record.called);
    assert.equal(post.callCount, 1);
  });
  for (const enabled of [false, true]) {
    it(`reserves the suppression marker when suppression is ${enabled ? "enabled" : "disabled"}`, async () => {
      const post = sinon.stub(axios, "post").callsFake(accept);
      const forged = { policyVersion: 1, service: "uma", action: "pass", rule: "forged" };
      const event = { ...info, paging_suppression: forged };
      const transport = new IncidentIOTransport(
        {},
        createConfig({ destination: { ...destination, ...(enabled ? { suppression } : {}) } })
      );
      await send(transport, event);
      const marker = post.firstCall.args[1].metadata.paging_suppression;
      if (enabled) {
        assert.equal(marker.service, "acx");
        assert.notEqual(marker.rule, "forged");
      } else assert.isUndefined(marker);
      assert.strictEqual(event.paging_suppression, forged);
    });
  }
  it("reports suppression failure without sending an unsuppressed page", async () => {
    const post = sinon.stub(axios, "post");
    const store = { record: sinon.stub().rejects(new Error("suppression unavailable")) };
    const transport = new IncidentIOTransport(
      {},
      createConfig({ destination: { ...destination, suppression } }),
      store
    );
    const error = await send(transport, { ...info, error: "ECONNRESET" });
    assert.include(error.originalError.message, "suppression unavailable");
    assert.isFalse(post.called);
    assert.isTrue(transport.isFlushed);
  });
  it("rejects unknown policy/service configuration", () => {
    for (const change of [{ service: "otb" }, { policyVersion: 2 }, { projectId: "" }, { databaseId: "" }]) {
      assert.throws(() =>
        createConfig({ destination: { ...destination, suppression: { ...suppression, ...change } } })
      );
    }
  });
});
