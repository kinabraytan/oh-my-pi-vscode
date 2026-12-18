import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  shouldWarnMissingIntegration,
  startIntegrationCheck,
  type IntegrationCheckState,
} from "../src/terminal/integrationCheck";

const base: IntegrationCheckState = {
  spawned: true,
  exited: false,
  bridgeAvailable: true,
  sessionEpoch: 4,
  expectedEpoch: 4,
  sessionConfirmed: false,
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("integration check", () => {
  it("warns only while the session is active, current, and unconfirmed", () => {
    assert.equal(shouldWarnMissingIntegration(base), true);
    assert.equal(shouldWarnMissingIntegration({ ...base, spawned: false }), false);
    assert.equal(shouldWarnMissingIntegration({ ...base, exited: true }), false);
    assert.equal(shouldWarnMissingIntegration({ ...base, bridgeAvailable: false }), false);
    assert.equal(shouldWarnMissingIntegration({ ...base, sessionEpoch: 5 }), false);
    assert.equal(shouldWarnMissingIntegration({ ...base, expectedEpoch: undefined }), false);
    assert.equal(shouldWarnMissingIntegration({ ...base, sessionConfirmed: true }), false);
  });

  it("warns once after the delay when the integration is still missing", async () => {
    let warnings = 0;
    startIntegrationCheck({
      timeoutMs: 10,
      state: () => base,
      warn: () => {
        warnings += 1;
      },
    });
    await wait(40);
    assert.equal(warnings, 1);
  });

  it("skips the warning when state changed before the timer fires", async () => {
    let warnings = 0;
    startIntegrationCheck({
      timeoutMs: 10,
      state: () => ({ ...base, sessionConfirmed: true }),
      warn: () => {
        warnings += 1;
      },
    });
    await wait(40);
    assert.equal(warnings, 0);
  });

  it("cancels a pending check", async () => {
    let warnings = 0;
    const cancel = startIntegrationCheck({
      timeoutMs: 20,
      state: () => base,
      warn: () => {
        warnings += 1;
      },
    });
    cancel();
    await wait(50);
    assert.equal(warnings, 0);
  });
});
