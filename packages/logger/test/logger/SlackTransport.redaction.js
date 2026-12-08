const { assert } = require("chai");
const sinon = require("sinon");
const axios = require("axios");

const webhook = "https://slack.test/secret-webhook";

// Mirrors Polymarket ancillary data: one very long line with dense escaped quotes and newlines.
const ancillaryLine = `Ancillary data: {{\\type\\:1,description:${"resolve to \\\\\\Over\\\\\\ if.\\\\n".repeat(
  160
)}}}`;

describe("SlackTransport: redact over-long lines", function () {
  let post;
  let SlackTransport;

  beforeEach(function () {
    post = sinon.stub().resolves({ status: 200 });
    sinon.stub(axios, "create").returns({ post });
    delete require.cache[require.resolve("../../dist/logger/SlackTransport.js")];
    SlackTransport = require("../../dist/logger/SlackTransport.js");
  });

  afterEach(function () {
    sinon.restore();
    delete require.cache[require.resolve("../../dist/logger/SlackTransport.js")];
  });

  it("redacts backslash-heavy lines at every cut position without producing invalid JSON", function () {
    for (let offset = 0; offset < 8; offset++) {
      const block = { type: "section", text: { type: "mrkdwn", text: "x".repeat(offset) + ancillaryLine } };
      const redacted = SlackTransport.redactSectionBlock(block);
      assert.isAtMost(JSON.stringify(redacted).length, SlackTransport.SLACK_MAX_CHAR_LIMIT);
      assert.include(redacted.text.text, "-MESSAGE REDACTED DUE TO LENGTH-");
      assert.isTrue(redacted.text.text.startsWith("x".repeat(offset) + "Ancillary data:"));
    }
  });

  it("delivers a monitor alert whose ancillary data line exceeds the Slack limit", async function () {
    this.timeout(10000); // Chunks are paced one second apart.
    const slack = SlackTransport.createSlackTransport({ defaultWebHookUrl: webhook });
    const errors = [];
    slack.on("error", (error) => errors.push(error));

    slack.log(
      {
        level: "warn",
        at: "OptimisticOracleContractMonitor",
        message: "OptimisticOracleV2: Price Request Alert",
        // The one-character prefix places the old JSON cut directly after a backslash.
        mrkdwn: `requested a price for the identifier: YES_OR_NO_QUERY.\nx${ancillaryLine}\nCollateral currency address is 0x0.`,
      },
      () => undefined
    );
    await slack.flush();

    assert.deepEqual(errors, []);
    assert.isAtLeast(post.callCount, 1);
    for (const call of post.getCalls()) {
      assert.isAtMost(JSON.stringify(call.args[1].blocks).length, SlackTransport.SLACK_MAX_CHAR_LIMIT);
    }
    assert.include(JSON.stringify(post.getCalls().map((call) => call.args[1])), "MESSAGE REDACTED DUE TO LENGTH");
  });
});
