const { assert } = require("chai");
const sinon = require("sinon");
const axios = require("axios");
const { createNewLogger, waitForLogger } = require("../../dist/logger/Logger");
const { createSlackTransport } = require("../../dist/logger/SlackTransport");
const { IncidentIOTransport, createConfig } = require("../../dist/logger/IncidentIOTransport");
const { PagerDutyV2Transport } = require("../../dist/logger/PagerDutyV2Transport");
const PagerDutyShared = require("../../dist/shared/PagerDutyV2Transport");
const { advanceCounter } = require("../../dist/logger/IncidentSuppression");

const suppression = {
  projectId: "offline-fixture",
  databaseId: "logger-suppression",
  service: "uma",
  policyVersion: 1,
};
let sequence = 0;
describe("Logger: Slack failure paging parity", function () {
  let clock, logger, slackPost, incidentPost, pd, record, incident;
  function setup(policy = suppression) {
    let timestamps = [];
    record = sinon.stub().callsFake(async (_config, rule) => {
      const next = advanceCounter(timestamps, Date.now(), rule);
      timestamps = next.timestamps;
      return next.decision;
    });
    const destination = {
      url: "https://api.incident.io/v2/alert_events/http/fixture",
      token: "fixture",
      ...(policy ? { suppression: policy } : {}),
    };
    incident = new IncidentIOTransport({}, createConfig({ destination }), { record });
    const slack = createSlackTransport({ defaultWebHookUrl: `https://slack.test/parity-${sequence++}` });
    const pagerDuty = new PagerDutyV2Transport(
      { level: "error" },
      { integrationKey: "fixture", logTransportErrors: true }
    );
    logger = createNewLogger([slack, pagerDuty, incident], { createConsoleTransport: false }, "uma-bot", "fixture-run");
    return slack;
  }
  function emitTwoFailures() {
    logger.info({ at: "Bot", message: "first", privatePayload: "must-not-forward" });
    logger.info({ at: "Bot", message: "second", privatePayload: "must-not-forward" });
  }
  beforeEach(function () {
    clock = sinon.useFakeTimers();
    slackPost = sinon.stub().rejects({ response: { status: 400 } });
    sinon.stub(axios, "create").returns({ post: slackPost });
    incidentPost = sinon.stub(axios, "post").callsFake(async (_url, body) => ({
      status: 202,
      data: { status: "accepted", deduplication_key: body.deduplication_key },
    }));
    pd = sinon.stub(PagerDutyShared, "sendPagerDutyEvent").resolves();
  });
  afterEach(function () {
    logger?.close();
    logger?.transportErrorLogger.close();
    sinon.restore();
    clock.restore();
  });
  it("counts actual Slack failures under rule 9, keeps PD, and forwards only the safe summary", async function () {
    setup();
    logger.info({ at: "Bot", message: "first", privatePayload: "must-not-forward" });
    await clock.tickAsync(100);
    assert.equal(record.callCount, 1);
    assert.equal(incidentPost.callCount, 0);
    assert.equal(pd.callCount, 1);
    logger.info({ at: "Bot", message: "second", privatePayload: "must-not-forward" });
    await clock.tickAsync(1100);
    assert.equal(record.callCount, 2);
    assert.equal(record.firstCall.args[1].id, "9");
    assert.notEqual(record.firstCall.args[2], record.secondCall.args[2]);
    assert.equal(pd.callCount, 2);
    assert.equal(incidentPost.callCount, 1);
    const payload = incidentPost.firstCall.args[1];
    assert.equal(payload.metadata.paging_suppression.rule, "9");
    assert.equal(payload.metadata.paging_suppression.count, 2);
    assert.equal(payload.metadata["bot-identifier"], "uma-bot");
    assert.equal(payload.metadata["run-identifier"], "fixture-run");
    assert.notInclude(JSON.stringify(payload), "must-not-forward");
    assert.notInclude(JSON.stringify(payload), "slack.test");
    assert.notProperty(payload.metadata, "originalError");
    assert.notProperty(payload.metadata, "originalInfo");
  });
  for (const [label, policy] of [
    ["disabled", null],
    ["ACX", { ...suppression, service: "acx" }],
  ]) {
    it(`keeps Slack failures PD-only when suppression is ${label}`, async function () {
      setup(policy);
      emitTwoFailures();
      await clock.tickAsync(1500);
      assert.equal(pd.callCount, 2);
      assert.equal(record.callCount, 0);
      assert.equal(incidentPost.callCount, 0);
    });
  }
  it("reports incident.io delivery failure to PD without sending it back to incident.io or Slack", async function () {
    setup();
    incidentPost.resolves({ status: 400 });
    emitTwoFailures();
    await clock.tickAsync(1500);
    assert.equal(slackPost.callCount, 2);
    assert.equal(incidentPost.callCount, 1);
    assert.equal(record.callCount, 2);
    assert.equal(pd.callCount, 3);
    assert.include(pd.thirdCall.args[1].message, "incident.io transport");
  });
  it("includes forwarded Slack failure delivery in waitForLogger", async function () {
    setup();
    let release;
    incidentPost.callsFake(
      (_url, body) =>
        new Promise((resolve) => {
          release = () =>
            resolve({ status: 202, data: { status: "accepted", deduplication_key: body.deduplication_key } });
        })
    );
    emitTwoFailures();
    await clock.tickAsync(1500);
    let done = false;
    const waiting = waitForLogger(logger).then(() => {
      done = true;
    });
    await clock.tickAsync(500);
    assert.isFalse(done);
    assert.isFalse(incident.isFlushed);
    release();
    await clock.tickAsync(500);
    await waiting;
    assert.isTrue(done);
  });
});
