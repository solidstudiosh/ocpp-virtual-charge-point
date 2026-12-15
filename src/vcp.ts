import * as util from "node:util";

import { serve, type ServerType } from "@hono/node-server";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { logger } from "./logger";
import { call } from "./messageFactory";
import type { OcppCall, OcppCallError, OcppCallResult } from "./ocppMessage";
import {
  type OcppMessageHandler,
  resolveMessageHandler,
} from "./ocppMessageHandler";
import { ocppOutbox } from "./ocppOutbox";
import { OcppVersion, toProtocolVersion } from "./ocppVersion";
import type { Ocpp12Namespace } from "./soap/ocpp12Schema";
import { SoapTransport } from "./soap/soapTransport";
import {
  getOcppOutgoingMessages,
  validateOcppIncomingRequest,
  validateOcppIncomingResponse,
  validateOcppOutgoingRequest,
  validateOcppOutgoingResponse,
} from "./schemaValidator";
import { TransactionManager } from "./transactionManager";
import { heartbeatOcppMessage } from "./v16/messages/heartbeat";
import { close } from "./close";
import type { OcppTransport } from "./transport/ocppTransport";
import { WsJsonTransport } from "./transport/wsJsonTransport";

export interface VCPHooks {
  onClose?: (code?: number, reason?: string) => void;
  onError?: (error: Error) => void;
  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  onSend?: (call: OcppCall<any>) => void;
  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  onCallResult?: (call: OcppCall<any>, result: OcppCallResult<any>) => void;
  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  onCallError?: (error: OcppCallError<any>) => void;
}

export interface VCPOptions {
  ocppVersion: OcppVersion;
  endpoint: string;
  chargePointId: string;
  basicAuthPassword?: string;
  adminPort?: number;
  /** OCPP 1.2 only: `endpoint` is then the CentralSystemService URL. */
  soap?: {
    namespace: Ocpp12Namespace;
    /** Port of the VCP's own ChargePointService. */
    serverPort: number;
    /** ChargePointService URL the central system can reach (wsa:From). */
    advertisedUrl: string;
  };
  /** For a process that embeds the VCP: it observes the connection instead of the VCP exiting. */
  hooks?: VCPHooks;
}

interface LogEntry {
  type: "Application";
  timestamp: string;
  level: string;
  message: string;
  metadata: Record<string, unknown>;
}

export class VCP {
  private transport?: OcppTransport;
  private adminServer?: ServerType;
  private messageHandler: OcppMessageHandler;
  private heartbeatIntervalId?: ReturnType<typeof setInterval>;

  private isFinishing = false;

  private postMessageActions: Record<string, () => void | Promise<void>> = {};

  transactionManager = new TransactionManager();

  private acceptNextRemoteStartWithoutTransaction = false;
  private rejectNextRemoteStart = false;
  private ignoreNextRemoteStop = false;

  constructor(private vcpOptions: VCPOptions) {
    this.messageHandler = resolveMessageHandler(vcpOptions.ocppVersion);
    if (vcpOptions.adminPort) {
      const adminApi = new Hono();
      adminApi.get("/health", (c) => c.text("OK"));
      adminApi.post(
        "/execute",
        zValidator(
          "json",
          z.object({
            action: z.string(),
            payload: z.any(),
          }),
        ),
        (c) => {
          const validated = c.req.valid("json");
          try {
            this.send(call(validated.action, validated.payload));
          } catch (error) {
            logger.error(
              `Admin command ${validated.action} not sent: ${String(error)}`,
            );
            return c.text(`Not sent: ${String(error)}`, 503);
          }
          return c.text("OK");
        },
      );
      adminApi.post("/remote-start/accept-without-transaction", (c) => {
        this.acceptNextRemoteStartWithoutTransaction = true;
        logger.info(
          "The next remote start will be accepted without starting a transaction",
        );
        return c.text("OK");
      });
      adminApi.delete("/remote-start/accept-without-transaction", (c) => {
        logger.info(
          `Remote start without transaction disarmed (was ${this.acceptNextRemoteStartWithoutTransaction ? "armed" : "not armed"})`,
        );
        this.acceptNextRemoteStartWithoutTransaction = false;
        return c.text("OK");
      });
      adminApi.post("/remote-start/reject", (c) => {
        this.rejectNextRemoteStart = true;
        logger.info("The next remote start will be rejected");
        return c.text("OK");
      });
      adminApi.delete("/remote-start/reject", (c) => {
        logger.info(
          `Remote start rejection disarmed (was ${this.rejectNextRemoteStart ? "armed" : "not armed"})`,
        );
        this.rejectNextRemoteStart = false;
        return c.text("OK");
      });
      adminApi.post("/remote-stop/ignore", (c) => {
        this.ignoreNextRemoteStop = true;
        logger.info(
          "The next remote stop will be accepted without stopping the transaction",
        );
        return c.text("OK");
      });
      adminApi.delete("/remote-stop/ignore", (c) => {
        logger.info(
          `Remote stop ignore disarmed (was ${this.ignoreNextRemoteStop ? "armed" : "not armed"})`,
        );
        this.ignoreNextRemoteStop = false;
        return c.text("OK");
      });
      this.adminServer = serve({
        fetch: adminApi.fetch,
        port: vcpOptions.adminPort,
      });
    }
  }

  /**
   * True once after the admin API armed it: the caller answers the remote start `Rejected`, as a station that
   * refuses it for a reason of its own (e.g. a fault or a local lock).
   */
  takeRemoteStartRejection(): boolean {
    const armed = this.rejectNextRemoteStart;
    this.rejectNextRemoteStart = false;
    return armed;
  }

  /**
   * True once after the admin API armed it: the caller accepts the remote stop but keeps the transaction running,
   * like a station that is slow to end it; the transaction is then ended by a later StopTransaction / TransactionEvent.
   */
  takeRemoteStopIgnore(): boolean {
    const armed = this.ignoreNextRemoteStop;
    this.ignoreNextRemoteStop = false;
    return armed;
  }

  /**
   * True once after the admin API armed it: the caller accepts the remote start but never starts the
   * transaction, like a station whose driver does not plug in.
   */
  takeRemoteStartWithoutTransaction(): boolean {
    const armed = this.acceptNextRemoteStartWithoutTransaction;
    this.acceptNextRemoteStartWithoutTransaction = false;
    return armed;
  }

  async connect(): Promise<void> {
    logger.info(`Connecting... | ${util.inspect(this.vcpOptions)}`);
    this.isFinishing = false;
    this.transport = this.createTransport();
    return this.transport.connect({
      onCall: (ocppCall) => this._onCall(ocppCall),
      onCallResult: (messageId, payload) =>
        this._onCallResult(messageId, payload),
      onCallError: (error) => {
        this.vcpOptions.hooks?.onCallError?.(error);
        this.messageHandler.handleCallError(this, error);
      },
      onClose: (code, reason) => this._onClose(code, reason),
      onError: (error) => {
        if (this.vcpOptions.hooks?.onError) {
          this.vcpOptions.hooks.onError(error);
          return;
        }
        close(this);
      },
    });
  }

  private createTransport(): OcppTransport {
    const { ocppVersion, endpoint, chargePointId, soap } = this.vcpOptions;
    if (ocppVersion === OcppVersion.OCPP_1_2) {
      if (!soap) {
        throw new Error("OCPP 1.2 needs the soap options");
      }
      return new SoapTransport({
        centralSystemUrl: endpoint,
        chargePointId,
        ...soap,
      });
    }
    return new WsJsonTransport({
      endpoint,
      chargePointId,
      protocol: toProtocolVersion(ocppVersion),
      basicAuthPassword: this.vcpOptions.basicAuthPassword,
    });
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  send(ocppCall: OcppCall<any>) {
    const transport = this.connectedTransport();
    // Applied before enqueueing so the outbox holds exactly what went out on
    // the wire - resHandlers read the payload back from there.
    const beforeSend = getOcppOutgoingMessages(this.vcpOptions.ocppVersion)[
      ocppCall.action
    ]?.beforeSend;
    const resolvedCall = beforeSend
      ? { ...ocppCall, payload: beforeSend(this, ocppCall.payload) }
      : ocppCall;
    ocppOutbox.enqueue(resolvedCall);
    this.vcpOptions.hooks?.onSend?.(resolvedCall);
    transport.sendCall(resolvedCall, () =>
      validateOcppOutgoingRequest(
        this.vcpOptions.ocppVersion,
        resolvedCall.action,
        JSON.parse(JSON.stringify(resolvedCall.payload)),
      ),
    );
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  respond(result: OcppCallResult<any>) {
    const transport = this.connectedTransport();
    transport.sendCallResult(
      result.messageId,
      result.action,
      result.payload,
      () =>
        validateOcppIncomingResponse(
          this.vcpOptions.ocppVersion,
          result.action,
          JSON.parse(JSON.stringify(result.payload)),
        ),
    );
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  respondError(error: OcppCallError<any>) {
    this.connectedTransport().sendCallError(error);
  }

  /** Drops the connection the way a lost network would: no closing handshake where the transport can avoid one. */
  dropConnection() {
    if (this.transport?.drop) {
      this.transport.drop();
    } else {
      this.transport?.close();
    }
  }

  configureHeartbeat(interval: number) {
    if (this.heartbeatIntervalId) {
      clearInterval(this.heartbeatIntervalId);
    }
    this.heartbeatIntervalId = setInterval(() => {
      this.send(heartbeatOcppMessage.request({}));
    }, interval);
  }

  close() {
    if (!this.transport) {
      throw new Error(
        "Trying to close a Websocket that was not opened. Call connect() first",
      );
    }
    this.isFinishing = true;
    this.transactionManager.stopAllTransactions();
    if (this.heartbeatIntervalId) {
      clearInterval(this.heartbeatIntervalId);
      this.heartbeatIntervalId = undefined;
    }
    this.transport.close();
    this.transport = undefined;
    if (this.adminServer) {
      this.adminServer.close();
      this.adminServer = undefined;
    }
  }

  async getDiagnosticData(): Promise<LogEntry[]> {
    try {
      // Get logs from Winston logger's memory
      const transport = logger.transports[0];

      // Create a promise that resolves with collected logs
      const logStream = new Promise<LogEntry[]>((resolve) => {
        const entries: LogEntry[] = [];

        // Listen for new logs
        transport.on(
          "logged",
          (info: {
            timestamp: string;
            level: string;
            message: string;
            [key: string]: unknown;
          }) => {
            entries.push({
              type: "Application",
              timestamp: info.timestamp || new Date().toISOString(),
              level: info.level,
              message: info.message,
              metadata: Object.fromEntries(
                Object.entries(info).filter(
                  ([key]) => !["timestamp", "level", "message"].includes(key),
                ),
              ),
            });
          },
        );

        // Resolve after a short delay to collect recent logs
        setTimeout(() => resolve(entries), 10000);
      });

      return await logStream;
    } catch (err) {
      logger.error("Failed to read application logs:", err);
      return [];
    }
  }

  async postMessageAction(
    action: string,
    callback: () => void | Promise<void>,
  ) {
    this.postMessageActions[action] = callback;
  }

  private connectedTransport(): OcppTransport {
    if (!this.transport) {
      throw new Error("Websocket not initialized. Call connect() first");
    }
    return this.transport;
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private _onCall({ messageId, action, payload }: OcppCall<any>) {
    validateOcppIncomingRequest(this.vcpOptions.ocppVersion, action, payload);
    this.messageHandler.handleCall(this, { messageId, action, payload });
    if (this.postMessageActions[action]) {
      logger.info(`Executing postMessageAction for ${action}`);
      this.postMessageActions[action]();
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private _onCallResult(messageId: string, payload: any) {
    const enqueuedCall = ocppOutbox.get(messageId);
    if (!enqueuedCall) {
      if (process.env.CONTINUE_ON_UNKNOWN_MESSAGE_ID) {
        return;
      }
      throw new Error(`Received CallResult for unknown messageId=${messageId}`);
    }
    validateOcppOutgoingResponse(
      this.vcpOptions.ocppVersion,
      enqueuedCall.action,
      payload,
    );
    const result = { messageId, payload, action: enqueuedCall.action };
    this.vcpOptions.hooks?.onCallResult?.(enqueuedCall, result);
    this.messageHandler.handleCallResult(this, enqueuedCall, result);
  }

  private _onClose(code: number, reason: string) {
    if (this.isFinishing) {
      return;
    }
    logger.info(`Connection closed. code=${code}, reason=${reason}`);
    if (this.vcpOptions.hooks?.onClose) {
      this.vcpOptions.hooks.onClose(code, reason);
      return;
    }
    close(this);
  }
}
