import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import { stateOfChargePercent } from "../../stateOfCharge";
import { logger } from "../../logger";
import { type OcppCall, OcppIncoming } from "../../ocppMessage";
import type { VCP } from "../../vcp";
import {
  ChargingProfileSchema,
  IdTokenTypeSchema,
  StatusInfoTypeSchema,
} from "./_common";
import { statusNotificationOcppOutgoing } from "./statusNotification";
import { transactionEventOcppOutgoing } from "./transactionEvent";

const RequestStartTransactionReqSchema = z.object({
  evseId: z.number().int().nullish(),
  remoteStartId: z.number().int(),
  idToken: IdTokenTypeSchema,
  chargingProfile: ChargingProfileSchema.nullish(),
  groupIdToken: IdTokenTypeSchema.nullish(),
});
type RequestStartTransactionReqType = typeof RequestStartTransactionReqSchema;

const RequestStartTransactionResSchema = z.object({
  status: z.enum(["Accepted", "Rejected"]),
  transactionId: z.string().max(36).nullish(),
  statusInfo: StatusInfoTypeSchema.nullish(),
});
type RequestStartTransactionResType = typeof RequestStartTransactionResSchema;

class RequestStartTransactionOcppIncoming extends OcppIncoming<
  RequestStartTransactionReqType,
  RequestStartTransactionResType
> {
  reqHandler = async (
    vcp: VCP,
    call: OcppCall<z.infer<RequestStartTransactionReqType>>,
  ): Promise<void> => {
    const transactionEvseId = call.payload.evseId ?? 1;
    const transactionConnectorId = 1;

    // Check if a transaction is already running on this connector of the EVSE
    if (
      !vcp.transactionManager.canStartNewTransaction(
        transactionConnectorId,
        transactionEvseId,
      )
    ) {
      vcp.respond(
        this.response(call, {
          status: "Rejected",
        }),
      );
      return;
    }

    if (vcp.takeRemoteStartRejection()) {
      logger.info(
        `RequestStartTransaction rejected on EVSE ${transactionEvseId} as armed through the admin API`,
      );
      vcp.respond(this.response(call, { status: "Rejected" }));
      return;
    }

    if (vcp.takeRemoteStartWithoutTransaction()) {
      logger.info(
        `RequestStartTransaction accepted on EVSE ${transactionEvseId} without starting a transaction`,
      );
      vcp.respond(this.response(call, { status: "Accepted" }));
      return;
    }

    const transactionId = uuidv4();
    vcp.transactionManager.startTransaction(vcp, {
      transactionId: transactionId,
      idTag: call.payload.idToken.idToken,
      evseId: transactionEvseId,
      connectorId: transactionConnectorId,
      meterValuesCallback: async (transactionStatus) => {
        const stateOfCharge = stateOfChargePercent(
          transactionStatus.meterValue,
        );
        vcp.send(
          transactionEventOcppOutgoing.request({
            eventType: "Updated",
            timestamp: new Date().toISOString(),
            seqNo: 0,
            triggerReason: "MeterValuePeriodic",
            transactionInfo: {
              transactionId: transactionId,
            },
            evse: {
              id: transactionEvseId,
              connectorId: transactionConnectorId,
            },
            meterValue: [
              {
                timestamp: new Date().toISOString(),
                sampledValue: [
                  {
                    value: transactionStatus.meterValue,
                    measurand: "Energy.Active.Import.Register",
                    unitOfMeasure: {
                      unit: "Wh",
                    },
                  },
                  ...(stateOfCharge === undefined
                    ? []
                    : [
                        {
                          value: stateOfCharge,
                          measurand: "SoC" as const,
                          location: "EV" as const,
                          unitOfMeasure: {
                            unit: "Percent",
                          },
                        },
                      ]),
                ],
              },
            ],
          }),
        );
      },
    });
    vcp.respond(
      this.response(call, {
        status: "Accepted",
      }),
    );
    vcp.send(
      statusNotificationOcppOutgoing.request({
        evseId: transactionEvseId,
        connectorId: transactionConnectorId,
        connectorStatus: "Occupied",
        timestamp: new Date().toISOString(),
      }),
    );
    vcp.send(
      transactionEventOcppOutgoing.request({
        eventType: "Started",
        timestamp: new Date().toISOString(),
        seqNo: 0,
        triggerReason: "Authorized",
        transactionInfo: {
          transactionId: transactionId,
          remoteStartId: call.payload.remoteStartId,
        },
        idToken: call.payload.idToken,
        evse: {
          id: transactionEvseId,
          connectorId: transactionConnectorId,
        },
        meterValue: [
          {
            timestamp: new Date().toISOString(),
            sampledValue: [
              {
                value: 0,
                measurand: "Energy.Active.Import.Register",
                unitOfMeasure: {
                  unit: "Wh",
                },
              },
            ],
          },
        ],
      }),
    );
  };
}

export const requestStartTransactionOcppIncoming =
  new RequestStartTransactionOcppIncoming(
    "RequestStartTransaction",
    RequestStartTransactionReqSchema,
    RequestStartTransactionResSchema,
  );
