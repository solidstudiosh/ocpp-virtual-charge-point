import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { OcppCall, OcppCallResult } from "./ocppMessage";
import { OcppVersion } from "./ocppVersion";
import { messageHandlerV16 } from "./v16/messageHandler";
import { messageHandlerV201 } from "./v201/messageHandler";
import { messageHandlerV21 } from "./v21/messageHandler";
import { VCP } from "./vcp";

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const tick = () => new Promise((resolve) => setImmediate(resolve));

const cases = [
  {
    name: "1.6",
    version: OcppVersion.OCPP_1_6,
    handler: messageHandlerV16,
    action: "RemoteStopTransaction",
    transactionId: 42,
    stopAction: "StopTransaction",
  },
  {
    name: "2.0.1",
    version: OcppVersion.OCPP_2_0_1,
    handler: messageHandlerV201,
    action: "RequestStopTransaction",
    transactionId: "tx-42",
    stopAction: "TransactionEvent",
  },
  {
    name: "2.1",
    version: OcppVersion.OCPP_2_1,
    handler: messageHandlerV21,
    action: "RequestStopTransaction",
    transactionId: "tx-42",
    stopAction: "TransactionEvent",
  },
] as const;

for (const c of cases) {
  describe(`OCPP ${c.name} ignore next remote stop`, () => {
    let vcp: VCP;
    let admin: string;
    let answers: string[];
    let sent: string[];

    beforeEach(async () => {
      const adminPort = await freePort();
      admin = `http://127.0.0.1:${adminPort}/remote-stop/ignore`;
      vcp = new VCP({
        ocppVersion: c.version,
        endpoint: "ws://127.0.0.1:1",
        chargePointId: "TEST",
        adminPort,
      });
      answers = [];
      sent = [];
      vcp.respond = (result: OcppCallResult) => {
        answers.push((result.payload as { status: string }).status);
      };
      vcp.send = (call: OcppCall) => {
        sent.push(call.action);
      };
      vcp.transactionManager.startTransaction(vcp, {
        transactionId: c.transactionId,
        idTag: "TAG",
        evseId: 1,
        connectorId: 1,
        meterValuesCallback: async () => {},
      });
    });

    afterEach(() => {
      vcp.transactionManager.stopAllTransactions();
      const server = (vcp as unknown as { adminServer?: Server }).adminServer;
      server?.close();
      server?.closeAllConnections();
    });

    const remoteStop = async () => {
      c.handler.handleCall(vcp, {
        messageId: "m1",
        action: c.action,
        payload: { transactionId: c.transactionId },
      });
      await tick();
    };

    it("answers Accepted once after the admin POST without ending the transaction, then stops as usual", async () => {
      const armed = await fetch(admin, { method: "POST" });
      assert.equal(armed.status, 200);

      await remoteStop();
      assert.deepEqual(answers, ["Accepted"]);
      assert.deepEqual(sent, []);
      assert.equal(
        vcp.transactionManager.transactions.has(c.transactionId),
        true,
      );

      await remoteStop();
      assert.deepEqual(answers, ["Accepted", "Accepted"]);
      assert.deepEqual(sent, [c.stopAction, "StatusNotification"]);
    });

    it("stops the transaction as usual when nothing is armed", async () => {
      await remoteStop();
      assert.deepEqual(answers, ["Accepted"]);
      assert.deepEqual(sent, [c.stopAction, "StatusNotification"]);
    });

    it("stops the transaction after the admin DELETE disarmed it", async () => {
      await fetch(admin, { method: "POST" });
      const disarmed = await fetch(admin, { method: "DELETE" });
      assert.equal(disarmed.status, 200);

      await remoteStop();
      assert.deepEqual(answers, ["Accepted"]);
      assert.deepEqual(sent, [c.stopAction, "StatusNotification"]);
    });

    it("rejects an unknown transaction and leaves it armed", async () => {
      await fetch(admin, { method: "POST" });

      c.handler.handleCall(vcp, {
        messageId: "m0",
        action: c.action,
        payload: { transactionId: c.name === "1.6" ? 7 : "tx-7" },
      });
      await tick();
      assert.deepEqual(answers, ["Rejected"]);
      assert.equal(vcp.takeRemoteStopIgnore(), true);
    });
  });
}
