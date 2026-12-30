import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { OcppCall } from "./ocppMessage";
import { stateOfChargePercent } from "./stateOfCharge";
import { TransactionManager } from "./transactionManager";
import { startTransactionOcppMessage } from "./v16/messages/startTransaction";
import { messageHandlerV201 } from "./v201/messageHandler";
import { messageHandlerV21 } from "./v21/messageHandler";
import type { VCP } from "./vcp";

type MeterValuesCallback = Parameters<
  TransactionManager["startTransaction"]
>[1]["meterValuesCallback"];

interface Sample {
  value: string | number;
  measurand?: string;
  unit?: string;
  location?: string;
  unitOfMeasure?: { unit?: string };
}

const ENV = ["EV_SOC_START", "EV_BATTERY_KWH"] as const;

const fakeVcp = () => {
  const sent: OcppCall[] = [];
  const periodic: MeterValuesCallback[] = [];
  const transactionManager = new TransactionManager();
  transactionManager.startTransaction = (_vcp, props) => {
    periodic.push(props.meterValuesCallback);
  };
  const vcp = {
    transactionManager,
    takeRemoteStartRejection: () => false,
    takeRemoteStartWithoutTransaction: () => false,
    respond: () => {},
    send: (call: OcppCall) => sent.push(call),
  };
  return { vcp: vcp as unknown as VCP, sent, periodic };
};

const tick = (periodic: MeterValuesCallback[], energyWh: number) =>
  periodic[0]?.({
    transactionId: "t1",
    idTag: "T",
    connectorId: 1,
    startedAt: new Date(),
    meterValue: energyWh,
  });

const samples16 = (sent: OcppCall[]): Sample[] =>
  sent
    .filter((call) => call.action === "MeterValues")
    .flatMap(
      (call) =>
        (call.payload as { meterValue: { sampledValue: Sample[] }[] })
          .meterValue[0]?.sampledValue ?? [],
    );

const samples20 = (sent: OcppCall[]): Sample[] =>
  sent
    .filter(
      (call) =>
        call.action === "TransactionEvent" &&
        (call.payload as { eventType: string }).eventType === "Updated",
    )
    .flatMap(
      (call) =>
        (call.payload as { meterValue: { sampledValue: Sample[] }[] })
          .meterValue[0]?.sampledValue ?? [],
    );

const startV16 = async (vcp: VCP) => {
  await startTransactionOcppMessage.resHandler(
    vcp,
    {
      messageId: "m1",
      action: "StartTransaction",
      payload: {
        connectorId: 1,
        idTag: "T",
        meterStart: 0,
        timestamp: new Date().toISOString(),
      },
    },
    {
      messageId: "m1",
      action: "StartTransaction",
      payload: { idTagInfo: { status: "Accepted" }, transactionId: 7 },
    },
  );
};

const remoteStart20 = async (
  handler: typeof messageHandlerV201 | typeof messageHandlerV21,
  vcp: VCP,
) => {
  handler.handleCall(vcp, {
    messageId: "m1",
    action: "RequestStartTransaction",
    payload: { remoteStartId: 1, idToken: { idToken: "T", type: "ISO14443" } },
  });
  await Promise.resolve();
};

describe("EV state of charge", () => {
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const name of ENV) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of ENV) {
      const value = saved.get(name);
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it("is not simulated unless EV_SOC_START is set", () => {
    assert.equal(stateOfChargePercent(5000), undefined);
  });

  it("grows from EV_SOC_START with the energy charged into a 60 kWh battery by default", () => {
    process.env.EV_SOC_START = "20";
    assert.equal(stateOfChargePercent(0), 20);
    assert.equal(stateOfChargePercent(6000), 30);
  });

  it("uses EV_BATTERY_KWH as the battery size", () => {
    process.env.EV_SOC_START = "20";
    process.env.EV_BATTERY_KWH = "10";
    assert.equal(stateOfChargePercent(5000), 70);
  });

  it("stops at 100 percent", () => {
    process.env.EV_SOC_START = "90";
    assert.equal(stateOfChargePercent(60000), 100);
  });

  it("falls back to 60 kWh when EV_BATTERY_KWH is not a positive number", () => {
    process.env.EV_SOC_START = "20";
    process.env.EV_BATTERY_KWH = "zero";
    assert.equal(stateOfChargePercent(6000), 30);
    process.env.EV_BATTERY_KWH = "0";
    assert.equal(stateOfChargePercent(6000), 30);
  });

  describe("OCPP 1.6 periodic MeterValues", () => {
    it("carry only energy when SoC is not simulated", async () => {
      const { vcp, sent, periodic } = fakeVcp();
      await startV16(vcp);
      await tick(periodic, 6000);
      assert.deepEqual(
        samples16(sent).map((sample) => sample.measurand),
        ["Energy.Active.Import.Register"],
      );
    });

    it("add the EV's SoC in percent", async () => {
      process.env.EV_SOC_START = "20";
      const { vcp, sent, periodic } = fakeVcp();
      await startV16(vcp);
      await tick(periodic, 6000);
      const soc = samples16(sent).find((sample) => sample.measurand === "SoC");
      assert.deepEqual(soc, {
        value: "30",
        measurand: "SoC",
        unit: "Percent",
        location: "EV",
      });
    });
  });

  for (const [version, handler] of [
    ["2.0.1", messageHandlerV201],
    ["2.1", messageHandlerV21],
  ] as const) {
    describe(`OCPP ${version} periodic TransactionEvent`, () => {
      it("carries only energy when SoC is not simulated", async () => {
        const { vcp, sent, periodic } = fakeVcp();
        await remoteStart20(handler, vcp);
        await tick(periodic, 6000);
        assert.deepEqual(
          samples20(sent).map((sample) => sample.measurand),
          ["Energy.Active.Import.Register"],
        );
      });

      it("adds the EV's SoC in percent", async () => {
        process.env.EV_SOC_START = "20";
        const { vcp, sent, periodic } = fakeVcp();
        await remoteStart20(handler, vcp);
        await tick(periodic, 6000);
        const soc = samples20(sent).find(
          (sample) => sample.measurand === "SoC",
        );
        assert.deepEqual(soc, {
          value: 30,
          measurand: "SoC",
          location: "EV",
          unitOfMeasure: { unit: "Percent" },
        });
      });
    });
  }
});
