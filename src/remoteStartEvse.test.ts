import assert from "node:assert/strict";
import { beforeEach, afterEach, describe, it } from "node:test";
import type { OcppCall, OcppCallResult } from "./ocppMessage";
import { OcppVersion } from "./ocppVersion";
import { messageHandlerV201 } from "./v201/messageHandler";
import { messageHandlerV21 } from "./v21/messageHandler";
import { VCP } from "./vcp";

const cases = [
  {
    name: "2.0.1",
    version: OcppVersion.OCPP_2_0_1,
    handler: messageHandlerV201,
  },
  { name: "2.1", version: OcppVersion.OCPP_2_1, handler: messageHandlerV21 },
] as const;

for (const c of cases) {
  describe(`OCPP ${c.name} remote start on a multi-EVSE station`, () => {
    let vcp: VCP;
    let answers: string[];

    beforeEach(() => {
      vcp = new VCP({
        ocppVersion: c.version,
        endpoint: "ws://127.0.0.1:1",
        chargePointId: "TEST",
      });
      answers = [];
      vcp.respond = (result: OcppCallResult) => {
        answers.push((result.payload as { status: string }).status);
      };
      vcp.send = (_call: OcppCall) => {};
    });

    afterEach(() => vcp.transactionManager.stopAllTransactions());

    const remoteStart = (evseId?: number) =>
      c.handler.handleCall(vcp, {
        messageId: "m1",
        action: "RequestStartTransaction",
        payload: {
          evseId,
          remoteStartId: 1,
          idToken: { idToken: "T", type: "ISO14443" },
        },
      });

    it("accepts a start on a free EVSE while another one is charging", () => {
      remoteStart(1);
      remoteStart(2);
      assert.deepEqual(answers, ["Accepted", "Accepted"]);
      assert.deepEqual(
        Array.from(vcp.transactionManager.transactions.values()).map(
          (transaction) => transaction.evseId,
        ),
        [1, 2],
      );
    });

    it("rejects a second start on the same EVSE", () => {
      remoteStart(2);
      remoteStart(2);
      assert.deepEqual(answers, ["Accepted", "Rejected"]);
    });

    it("rejects a start without an evseId while the default EVSE 1 is charging", () => {
      remoteStart(1);
      remoteStart();
      assert.deepEqual(answers, ["Accepted", "Rejected"]);
    });
  });
}
