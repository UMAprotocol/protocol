const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");

describe("ServerlessSpoke credential-safe diagnostics", function () {
  it("omits credentials from diagnostics while preserving child environment and overrides", async function () {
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
              queueMicrotask(() => child.emit("exit", 0));
              return child;
            },
          };
        throw new Error(`Unexpected module: ${name}`);
      },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/ServerlessSpoke.js"), "utf8"), context);
    await moduleStub.exports.Poll(logger, 8080);
    const res = {
      status() {
        return this;
      },
      send() {
        return this;
      },
    };
    await handler(
      {
        body: {
          serverlessCommand: "true",
          environmentVariables: {
            INCIDENT_IO_CONFIG: "request-secret-marker",
            BOT_IDENTIFIER: "test-bot",
          },
        },
      },
      res
    );
    assert.equal(childEnv.INCIDENT_IO_CONFIG, "request-secret-marker");
    assert.equal(childEnv.RETAINED_SETTING, "keep-me");
    const diagnostics = JSON.stringify(logs);
    assert(!diagnostics.includes("inherited-secret-marker"));
    assert(!diagnostics.includes("request-secret-marker"));
    assert(diagnostics.includes("test-bot"));
    assert(diagnostics.includes("INCIDENT_IO_CONFIG"));
  });
});
