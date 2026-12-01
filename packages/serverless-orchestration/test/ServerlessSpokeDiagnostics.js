const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");

describe("ServerlessSpoke credential-safe diagnostics", function () {
  const scenarios = [
    { name: "successful exit", command: "true", exitCode: 0, status: 200 },
    { name: "non-zero exit", command: "false", exitCode: 1, status: 500, error: "Process exited with code 1" },
    {
      name: "signal termination",
      command: "true",
      exitCode: null,
      signal: "SIGTERM",
      status: 500,
      error: "Process exited with signal SIGTERM",
    },
    { name: "missing command", status: 500, error: "Missing serverlessCommand in json body" },
  ];
  for (const scenario of scenarios) {
    it(`omits credentials on ${scenario.name} and preserves useful diagnostics`, async function () {
      const logs = [];
      let handler;
      let childEnv;
      const app = {
        use() {},
        post(_path, callback) {
          handler = callback;
        },
        listen(_port, callback) {
          callback();
          return {};
        },
      };
      const express = () => app;
      express.json = () => ({});
      const logger = { debug: (entry) => logs.push(entry) };
      const fakeProcess = {
        env: { INCIDENT_IO_CONFIG: "inherited-secret-marker", RETAINED_SETTING: "keep-me" },
        stdout: {},
        stderr: {},
      };
      const moduleStub = { exports: {} };
      const context = {
        module: moduleStub,
        process: fakeProcess,
        require(name) {
          if (name === "express") return express;
          if (name === "@uma/logger") return { createNewLogger: () => logger, delay: async () => {} };
          if (name === "child_process")
            return {
              spawn(_cmd, _args, options) {
                childEnv = options.env;
                const child = new EventEmitter();
                child.stdout = child.stderr = { pipe() {} };
                queueMicrotask(() => child.emit("exit", scenario.exitCode, scenario.signal));
                return child;
              },
            };
          throw new Error(`Unexpected module: ${name}`);
        },
      };
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/ServerlessSpoke.js"), "utf8"), context);
      await moduleStub.exports.Poll(logger, 8080);
      let responseStatus;
      let responseBody;
      const res = {
        status(code) {
          responseStatus = code;
          return this;
        },
        send(body) {
          responseBody = body;
          return this;
        },
      };
      await handler(
        {
          body: {
            serverlessCommand: scenario.command,
            environmentVariables: {
              INCIDENT_IO_CONFIG: "request-secret-marker",
              BOT_IDENTIFIER: "test-bot",
            },
          },
        },
        res
      );
      assert.equal(responseStatus, scenario.status);
      assert.equal(responseBody.childProcessIdentifier, "test-bot");
      if (scenario.command) {
        assert.equal(childEnv.INCIDENT_IO_CONFIG, "request-secret-marker");
        assert.equal(childEnv.RETAINED_SETTING, "keep-me");
      } else {
        assert.equal(childEnv, undefined);
      }
      const diagnostics = JSON.stringify(logs);
      assert(!diagnostics.includes("inherited-secret-marker"));
      assert(!diagnostics.includes("request-secret-marker"));
      assert(diagnostics.includes("test-bot"));
      assert(diagnostics.includes("INCIDENT_IO_CONFIG"));
      assert(!JSON.stringify(responseBody).includes("request-secret-marker"));
      if (scenario.error) {
        assert(diagnostics.includes(scenario.error));
        assert(responseBody.error.includes(scenario.error));
      } else {
        assert.equal(responseBody.success, true);
      }
    });
  }
});
