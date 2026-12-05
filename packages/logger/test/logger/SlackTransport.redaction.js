const { assert } = require("chai");
const sinon = require("sinon");
const axios = require("axios");

const REDACTION_MARKER = "-MESSAGE REDACTED DUE TO LENGTH-";

describe("SlackTransport: redact lines over the character limit", function () {
  let clock;
  let post;
  let SlackTransport;

  beforeEach(function () {
    clock = sinon.useFakeTimers();
    post = sinon.stub().resolves({ status: 200 });
    sinon.stub(axios, "create").returns({ post });
    delete require.cache[require.resolve("../../dist/logger/SlackTransport.js")];
    SlackTransport = require("../../dist/logger/SlackTransport.js");
  });

  afterEach(function () {
    sinon.restore();
    clock.restore();
    delete require.cache[require.resolve("../../dist/logger/SlackTransport.js")];
  });

  async function deliver(mrkdwn) {
    const slack = SlackTransport.createSlackTransport({ defaultWebHookUrl: "https://slack.test/webhook" });
    const errors = [];
    slack.on("error", (error) => errors.push(error));
    slack.log({ level: "info", at: "Test", message: "long line", mrkdwn }, () => undefined);
    while (!slack.isFlushed) await clock.tickAsync(1000);
    return { errors, payloads: post.getCalls().map((call) => call.args[1]) };
  }

  // Ancillary data is logged as one line full of escaped quotes and backslashes, so the redaction point can fall
  // inside a JSON escape sequence for any alignment.
  for (let offset = 0; offset < 4; offset++) {
    it(`delivers an escape-heavy line when the redaction point is shifted by ${offset}`, async function () {
      const head = "h".repeat(offset) + "start ";
      const tail = " end";
      const mrkdwn = head + '\\\\\\type\\\\:1,\\"description\\":'.repeat(300) + tail;
      const { errors, payloads } = await deliver(mrkdwn);

      assert.isEmpty(errors);
      assert.isNotEmpty(payloads);
      for (const payload of payloads) {
        assert.isAtMost(JSON.stringify(payload.blocks).length, SlackTransport.SLACK_MAX_CHAR_LIMIT);
      }
      const text = payloads.flatMap((payload) => payload.blocks.map((block) => block.text?.text ?? "")).join("");
      assert.include(text, REDACTION_MARKER);
      assert.include(text, head);
      assert.include(text, tail);
    });
  }
});
