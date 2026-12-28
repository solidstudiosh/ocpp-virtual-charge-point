import { z } from "zod";
import { generateOCMF, getOCMFPublicKey } from "../../ocmfGenerator";
import { logger } from "../../logger";
import { type OcppCall, OcppIncoming } from "../../ocppMessage";
import type { VCP } from "../../vcp";
import { StatusInfoTypeSchema } from "./_common";
import { statusNotificationOcppOutgoing } from "./statusNotification";
import { transactionEventOcppOutgoing } from "./transactionEvent";

const RequestStopTransactionReqSchema = z.object({
  transactionId: z.string(),
});
type RequestStopTransactionReqType = typeof RequestStopTransactionReqSchema;

const RequestStopTransactionResSchema = z.object({
  status: z.enum(["Accepted", "Rejected"]),
  statusInfo: StatusInfoTypeSchema.nullish(),
});
type RequestStopTransactionResType = typeof RequestStopTransactionResSchema;

class RequestStopTransactionOcppIncoming extends OcppIncoming<
  RequestStopTransactionReqType,
  RequestStopTransactionResType
> {
  reqHandler = async (
    vcp: VCP,
    call: OcppCall<z.infer<RequestStopTransactionReqType>>,
  ): Promise<void> => {
    const { transactionId } = call.payload;
    const transaction = vcp.transactionManager.transactions.get(transactionId);
    if (!transaction) {
      vcp.respond(
        this.response(call, {
          status: "Rejected",
        }),
      );
      return;
    }

    vcp.respond(
      this.response(call, {
        status: "Accepted",
      }),
    );

    if (vcp.takeRemoteStopIgnore()) {
      logger.info(
        `RequestStopTransaction accepted for transaction ${transactionId} without stopping it, as armed through the admin API`,
      );
      return;
    }

    const ocmf = generateOCMF({
      startTime: transaction.startedAt,
      startEnergy: 0,
      endTime: new Date(),
      endEnergy: vcp.transactionManager.getMeterValue(transactionId) / 1000,
      idTag: transaction.idTag,
    });

    vcp.send(
      transactionEventOcppOutgoing.request({
        eventType: "Ended",
        timestamp: new Date().toISOString(),
        seqNo: 0,
        triggerReason: "RemoteStop",
        transactionInfo: {
          transactionId: transactionId,
        },
        evse: {
          id: transaction.evseId ?? 1,
          connectorId: transaction.connectorId,
        },
        meterValue: [
          {
            timestamp: new Date().toISOString(),
            sampledValue: [
              {
                value: vcp.transactionManager.getMeterValue(transactionId),
                signedMeterValue: {
                  signedMeterData: Buffer.from(ocmf).toString("base64"),
                  signingMethod: "", // Already included in the signedMeterData
                  encodingMethod: "OCMF",
                  publicKey: getOCMFPublicKey().toString("base64"),
                },
                context: "Transaction.End",
              },
            ],
          },
        ],
      }),
    );
    vcp.send(
      statusNotificationOcppOutgoing.request({
        evseId: transaction.evseId ?? 1,
        connectorId: transaction.connectorId,
        connectorStatus: "Available",
        timestamp: new Date().toISOString(),
      }),
    );
    vcp.transactionManager.stopTransaction(transactionId);
  };
}

export const requestStopTransactionOcppIncoming =
  new RequestStopTransactionOcppIncoming(
    "RequestStopTransaction",
    RequestStopTransactionReqSchema,
    RequestStopTransactionResSchema,
  );
