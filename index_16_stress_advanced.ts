import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { config as loadDotenv } from "dotenv";
import { logger } from "./src/logger";
import type {
  OcppCall,
  OcppCallError,
  OcppCallResult,
} from "./src/ocppMessage";
import { OcppVersion } from "./src/ocppVersion";
import { bootNotificationOcppMessage } from "./src/v16/messages/bootNotification";
import { meterValuesOcppMessage } from "./src/v16/messages/meterValues";
import { startTransactionOcppMessage } from "./src/v16/messages/startTransaction";
import { stopTransactionOcppMessage } from "./src/v16/messages/stopTransaction";
import { VCP } from "./src/vcp";

/**
 * Advanced OCPP 1.6 stress test: N stations, one charging session each, ramped up one by one.
 *
 * Ramp-up:
 *   Station i+1 connects only after station i has its session started (StartTransaction Accepted),
 *   failed, or hit START_TIMEOUT_MS - plus STAGGER_MS. So the CSMS sees a steady, gated ramp, not a burst.
 *
 * Each station:
 *   1. Connects (Basic Auth), sends BootNotification and waits for Accepted (Pending/Rejected: retried
 *      after the interval the CSMS gave).
 *   2. Sends StartTransaction and waits for the response - Accepted starts the session, anything else
 *      (or a CallError) fails the station.
 *   3. Sends MeterValues (Energy.Active.Import.Register in Wh + Power.Active.Import in W) every
 *      METER_INTERVAL_MS while the session runs. Ticks that fall while the station is offline are skipped.
 *   4. After SESSION_DURATION_MS sends StopTransaction and does not wait for the response - it assumes
 *      success. If the station is offline at that moment, the Stop (with the deadline's timestamp and
 *      meter value) goes out right after the next reconnect + BootNotification.
 *   5. Stays connected (heartbeats) until the whole run ends.
 *
 * Reconnects:
 *   A lost connection (close, error, or no open within CONNECT_TIMEOUT_MS) is retried with exponential
 *   backoff + jitter (RECONNECT_DELAY_MS .. RECONNECT_MAX_DELAY_MS). Every attempt is a fresh VCP; events
 *   from older ones are ignored, so a close + error pair never reconnects twice. After a reconnect the
 *   station boots again and then:
 *     - before the session started: resends StartTransaction,
 *     - during the session: keeps the same transactionId and deadline,
 *     - Stop pending: sends it.
 *
 * End of run:
 *   When every station is stopped or failed, the script waits EXIT_GRACE_MS (for the last Stop responses),
 *   prints a summary and exits: 0 if every session was stopped, 1 otherwise.
 *   Ctrl+C sends StopTransaction for every running session, one every STOP_STAGGER_MS (so the CSMS gets no
 *   burst), then waits EXIT_GRACE_MS and exits. Ctrl+C twice exits at once.
 *
 * Env vars:
 *   WS_URL                  CSMS endpoint (default ws://localhost:5555)
 *   POOL_COUNT              number of pools (default 50)
 *   STATIONS_PER_POOL       stations in each pool (default 4)
 *   POOL_START              first pool number (default 1)
 *   ID_PREFIX               station id prefix (default "CS_"); id = prefix + pool + "_" + station,
 *                           launched pool by pool: CS_1_1, CS_1_2 .. CS_1_4, CS_2_1 .. CS_50_4
 *   CP_COUNT                launch only the first N of those ids (default: all, 50 x 4 = 200)
 *   PASSWORD                shared Basic Auth password (optional)
 *   PASSWORD_TEMPLATE       per-station password, "{id}" is replaced by the station id,
 *                           e.g. "ocpp_password_{id}" (optional, wins over PASSWORD)
 *   RFID_TAG                idTag for Start/Stop (default "TEST")
 *   CONNECTOR_ID            connector used for the session (default 1)
 *   STAGGER_MS              pause after a station's session started, before the next station (default 1000)
 *   START_TIMEOUT_MS        max time from a station's first connect to session started; after it the
 *                           station gives up and the ramp moves on (default 60000)
 *   SESSION_DURATION_MS     session length (default 300000 = 5 min; 0 = never stop, run until Ctrl+C)
 *   METER_INTERVAL_MS       MeterValues interval (default 30000; 0 = no MeterValues)
 *   CHARGING_POWER_W        simulated charging power (default 11000)
 *   CONNECT_TIMEOUT_MS      max time for the WebSocket to open (default 15000)
 *   BOOT_TIMEOUT_MS         resend BootNotification when it gets no response within this (default 30000)
 *   RECONNECT_DELAY_MS      first reconnect delay (default 2000)
 *   RECONNECT_MAX_DELAY_MS  reconnect delay cap (default 60000)
 *   STATUS_INTERVAL_MS      how often to print the progress line (default 30000; 0 = off)
 *   STOP_STAGGER_MS         pause between StopTransactions after Ctrl+C (default 500)
 *   EXIT_GRACE_MS           wait after the last Stop before exiting (default 10000)
 *   LOG_LEVEL               VCP's own per-message logs; use "warn" to keep only this script's output
 *
 * Config file:
 *   All of the above are read from a dotenv file - a template with every variable is in
 *   stress.env.example (copy it, e.g. `cp stress.env.example .env.stress`).
 *     npx tsx index_16_stress_advanced.ts                     → reads .env.stress
 *     npx tsx index_16_stress_advanced.ts .env.o-int.stress   → reads the given file
 *   Variables set in the shell win over the file, e.g. `CP_COUNT=4 npx tsx index_16_stress_advanced.ts`.
 *   A variable missing in both falls back to the default listed above.
 *
 * Confirmation:
 *   Before anything connects, the script prints the resolved parameters and asks "Start? [y/N]".
 *   Only "y" / "yes" starts the run. Pass -y (or --yes) to skip the question, e.g. in CI:
 *     npx tsx index_16_stress_advanced.ts .env.o-int.stress -y
 */

const DEFAULT_CONFIG_FILE = ".env.stress";

const cliArgs = process.argv.slice(2);
const assumeYes = cliArgs.includes("-y") || cliArgs.includes("--yes");

function loadConfigFile(): string {
  const file =
    cliArgs.find((arg) => !arg.startsWith("-")) ?? DEFAULT_CONFIG_FILE;
  if (!existsSync(file)) {
    throw new Error(
      `Config file not found: ${file} - copy stress.env.example to ${DEFAULT_CONFIG_FILE}, or pass a file as the first argument`,
    );
  }
  const { error } = loadDotenv({ path: file });
  if (error) {
    throw error;
  }
  // VCP's logger was created during the imports, before this file was read - apply its LOG_LEVEL now.
  for (const transport of logger.transports) {
    transport.level = process.env.LOG_LEVEL ?? "info";
  }
  return file;
}

const configFile = loadConfigFile();

const intFromEnv = (name: string, defaultValue: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
};

const config = {
  wsUrl: process.env.WS_URL ?? "ws://localhost:5555",
  idPrefix: process.env.ID_PREFIX ?? "CS_",
  poolCount: intFromEnv("POOL_COUNT", 50),
  stationsPerPool: intFromEnv("STATIONS_PER_POOL", 4),
  poolStart: intFromEnv("POOL_START", 1),
  password: process.env.PASSWORD || undefined,
  passwordTemplate: process.env.PASSWORD_TEMPLATE || undefined,
  idTag: process.env.RFID_TAG ?? "TEST",
  connectorId: intFromEnv("CONNECTOR_ID", 1),
  staggerMs: intFromEnv("STAGGER_MS", 1000),
  startTimeoutMs: intFromEnv("START_TIMEOUT_MS", 60_000),
  sessionDurationMs: intFromEnv("SESSION_DURATION_MS", 300_000),
  meterIntervalMs: intFromEnv("METER_INTERVAL_MS", 30_000),
  chargingPowerW: intFromEnv("CHARGING_POWER_W", 11_000),
  connectTimeoutMs: intFromEnv("CONNECT_TIMEOUT_MS", 15_000),
  bootTimeoutMs: intFromEnv("BOOT_TIMEOUT_MS", 30_000),
  reconnectDelayMs: intFromEnv("RECONNECT_DELAY_MS", 2_000),
  reconnectMaxDelayMs: intFromEnv("RECONNECT_MAX_DELAY_MS", 60_000),
  statusIntervalMs: intFromEnv("STATUS_INTERVAL_MS", 30_000),
  stopStaggerMs: intFromEnv("STOP_STAGGER_MS", 500),
  exitGraceMs: intFromEnv("EXIT_GRACE_MS", 10_000),
};

/** Station ids in launch order: pool by pool, e.g. CS_1_1 .. CS_1_4, CS_2_1 .. */
const stationIds: string[] = [];
for (let pool = 0; pool < config.poolCount; pool++) {
  for (let station = 1; station <= config.stationsPerPool; station++) {
    stationIds.push(`${config.idPrefix}${config.poolStart + pool}_${station}`);
  }
}
stationIds.splice(intFromEnv("CP_COUNT", stationIds.length));
const totalStations = stationIds.length;

// Reset once the run is confirmed, so the time spent at the prompt does not count.
let runStartedAt = Date.now();

const elapsed = () => `t+${Math.round((Date.now() - runStartedAt) / 1000)}s`;
/** Wall-clock UTC, second precision - to line the run up with Grafana. */
const isoSeconds = (ms: number) =>
  new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const stamp = () => `${isoSeconds(Date.now())} ${elapsed()}`;
const log = (message: string) => console.log(`[stress ${stamp()}] ${message}`);
const warn = (message: string) =>
  console.warn(`[stress ${stamp()}] ⚠️  ${message}`);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
// ECONNREFUSED comes as an AggregateError with an empty message - its code says more.
const describeError = (error: Error & { code?: string }) =>
  error.message || error.code || error.name;

const stats = {
  connects: 0,
  reconnects: 0,
  meterValuesSent: 0,
  meterValuesSkipped: 0,
  stopsSent: 0,
  stopsByCsms: 0,
  uncaughtErrors: 0,
  startLatenciesMs: [] as number[],
};

/** Wall-clock milestones (epoch ms) for the summary's timeline. */
const timeline = {
  rampDoneAt: undefined as number | undefined,
  firstStopAt: undefined as number | undefined,
  lastStopAt: undefined as number | undefined,
};
function markStop() {
  const now = Date.now();
  timeline.firstStopAt ??= now;
  timeline.lastStopAt = now;
}

type Phase =
  | "waiting"
  | "connecting"
  | "starting"
  | "charging"
  | "stopped"
  | "failed";

type StartOutcome = "started" | "failed";

class Station {
  phase: Phase = "waiting";
  online = false;
  transactionId?: number;
  failReason?: string;

  private vcp?: VCP;
  // Bumped on every new connection and on shutdown; hooks of an older VCP see a stale value and do nothing.
  private generation = 0;
  private booted = false;
  private reconnectAttempt = 0;

  private startMessageId?: string;
  private startSentAt?: number;
  private startTimestamp?: string;
  private sessionStartedAt?: number;
  private stopAt?: number;

  private timers: {
    connect?: ReturnType<typeof setTimeout>;
    reconnect?: ReturnType<typeof setTimeout>;
    boot?: ReturnType<typeof setTimeout>;
    startTimeout?: ReturnType<typeof setTimeout>;
    sessionEnd?: ReturnType<typeof setTimeout>;
    meter?: ReturnType<typeof setInterval>;
  } = {};

  private resolveStartOutcome?: (outcome: StartOutcome) => void;

  constructor(
    readonly id: string,
    private readonly serialNumber: string,
  ) {}

  /** Resolves once the session started or the station gave up - the ramp waits on this. */
  start(): Promise<StartOutcome> {
    const outcome = new Promise<StartOutcome>((resolve) => {
      this.resolveStartOutcome = resolve;
    });
    this.phase = "connecting";
    this.timers.startTimeout = setTimeout(
      () =>
        this.fail(
          `no session within START_TIMEOUT_MS=${config.startTimeoutMs} (last phase: ${this.phase}, ${this.online ? "online" : "offline"})`,
        ),
      config.startTimeoutMs,
    );
    this.connect();
    return outcome;
  }

  /**
   * Sends StopTransaction now (Ctrl+C) instead of at the session deadline. Returns whether a Stop went out
   * - false when the session was already stopping, or the station is offline (the Stop then waits for reconnect).
   */
  stopNow(): boolean {
    if (this.phase !== "charging" || this.stopAt !== undefined) {
      return false;
    }
    return this.endSession();
  }

  shutdown() {
    this.generation++;
    this.clearAllTimers();
    this.online = false;
    this.disposeVcp();
  }

  get isDone() {
    return this.phase === "stopped" || this.phase === "failed";
  }

  // --- connection ---

  private connect() {
    const generation = ++this.generation;
    this.disposeVcp();
    this.booted = false;
    stats.connects++;

    // Hook callbacks are deferred with setImmediate so VCP finishes its own handling first (resHandlers,
    // heartbeat setup) before this script reacts - e.g. closes the VCP.
    const current = (fn: () => void) => () => {
      if (generation === this.generation) {
        fn();
      }
    };
    const vcp = new VCP({
      endpoint: config.wsUrl,
      chargePointId: this.id,
      ocppVersion: OcppVersion.OCPP_1_6,
      basicAuthPassword: this.password(),
      hooks: {
        onClose: (code, reason) =>
          setImmediate(
            current(() =>
              this.connectionLost(`closed (code=${code}, reason=${reason})`),
            ),
          ),
        onError: (error) =>
          setImmediate(
            current(() =>
              this.connectionLost(`error: ${describeError(error)}`),
            ),
          ),
        onSend: (call) => setImmediate(current(() => this.onSend(call))),
        onCallResult: (call, result) =>
          setImmediate(current(() => this.onCallResult(call, result))),
        onCallError: (error) =>
          setImmediate(current(() => this.onCallError(error))),
      },
    });
    this.vcp = vcp;

    this.timers.connect = setTimeout(
      current(() => {
        if (!this.online) {
          this.connectionLost(
            `not open within CONNECT_TIMEOUT_MS=${config.connectTimeoutMs}`,
          );
        }
      }),
      config.connectTimeoutMs,
    );

    vcp
      .connect()
      .then(current(() => this.onOpen()))
      .catch((error) =>
        setImmediate(
          current(() => this.connectionLost(`connect failed: ${error}`)),
        ),
      );
  }

  private onOpen() {
    clearTimeout(this.timers.connect);
    this.online = true;
    this.sendBoot();
  }

  private connectionLost(reason: string) {
    if (this.isDone) {
      return;
    }
    this.generation++;
    this.online = false;
    this.booted = false;
    clearTimeout(this.timers.connect);
    clearTimeout(this.timers.boot);
    this.disposeVcp();

    const backoff = Math.min(
      config.reconnectMaxDelayMs,
      config.reconnectDelayMs * 2 ** this.reconnectAttempt,
    );
    const reconnectIn = Math.round(backoff * (0.5 + Math.random() * 0.5));
    this.reconnectAttempt++;
    stats.reconnects++;
    warn(
      `[${this.id}] connection lost (${reason}) in phase ${this.phase}, reconnect #${this.reconnectAttempt} in ${reconnectIn} ms`,
    );
    this.timers.reconnect = setTimeout(() => this.connect(), reconnectIn);
  }

  private disposeVcp() {
    const vcp = this.vcp;
    this.vcp = undefined;
    if (!vcp) {
      return;
    }
    try {
      vcp.close();
    } catch {
      // Never opened, or already closed - nothing to release.
    }
  }

  private password(): string | undefined {
    if (config.passwordTemplate) {
      return config.passwordTemplate.split("{id}").join(this.id);
    }
    return config.password;
  }

  /** Sends only when the station is online and booted; returns whether it went out. */
  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private trySend(call: OcppCall<any>): boolean {
    if (!this.vcp || !this.online) {
      return false;
    }
    try {
      this.vcp.send(call);
      return true;
    } catch (error) {
      warn(`[${this.id}] ${call.action} not sent: ${error}`);
      return false;
    }
  }

  // --- boot ---

  private sendBoot() {
    clearTimeout(this.timers.boot);
    this.trySend(
      bootNotificationOcppMessage.request({
        chargePointVendor: "Solidstudio",
        chargePointModel: "VirtualChargePoint",
        chargePointSerialNumber: this.serialNumber,
        firmwareVersion: "1.0.0",
      }),
    );
    this.timers.boot = setTimeout(() => {
      warn(
        `[${this.id}] no BootNotification response within ${config.bootTimeoutMs} ms, resending`,
      );
      this.sendBoot();
    }, config.bootTimeoutMs);
  }

  private onBootAccepted() {
    clearTimeout(this.timers.boot);
    this.booted = true;
    this.reconnectAttempt = 0;

    if (this.phase === "connecting" || this.phase === "starting") {
      // "starting" here means the StartTransaction response was lost with the previous connection.
      this.sendStart();
    } else if (this.phase === "charging") {
      if (this.stopAt !== undefined) {
        this.sendStop();
      } else {
        log(
          `[${this.id}] back online, session continues (transactionId=${this.transactionId})`,
        );
      }
    }
  }

  // --- session ---

  private sendStart() {
    const resend = this.phase === "starting";
    this.phase = "starting";
    this.startTimestamp ??= new Date().toISOString();
    const call = startTransactionOcppMessage.request({
      connectorId: config.connectorId,
      idTag: config.idTag,
      meterStart: 0,
      timestamp: this.startTimestamp,
    });
    this.startMessageId = call.messageId;
    this.startSentAt = Date.now();
    if (resend) {
      warn(
        `[${this.id}] resending StartTransaction after reconnect (the CSMS may already hold a transaction for the first one)`,
      );
    }
    this.trySend(call);
  }

  private onStartResult(payload: {
    transactionId: number;
    idTagInfo: { status: string };
  }) {
    const latency = Date.now() - (this.startSentAt ?? Date.now());
    stats.startLatenciesMs.push(latency);
    this.startMessageId = undefined;

    if (payload.idTagInfo.status !== "Accepted") {
      // VCP's own resHandler already sends StopTransaction(DeAuthorized) + StatusNotification(Available).
      this.fail(
        `StartTransaction ${payload.idTagInfo.status} (transactionId=${payload.transactionId}, ${latency} ms)`,
      );
      return;
    }

    this.silenceBuiltInMeterValues(payload.transactionId);
    this.transactionId = payload.transactionId;
    this.sessionStartedAt = Date.now();
    this.phase = "charging";
    clearTimeout(this.timers.startTimeout);

    if (config.meterIntervalMs > 0) {
      this.timers.meter = setInterval(
        () => this.sendMeterValues(),
        config.meterIntervalMs,
      );
    }
    if (config.sessionDurationMs > 0) {
      this.timers.sessionEnd = setTimeout(
        () => this.endSession(),
        config.sessionDurationMs,
      );
    }
    log(
      `[${this.id}] ✓ session started, transactionId=${payload.transactionId}, StartTransaction took ${latency} ms`,
    );
    this.resolveStartOutcome?.("started");
  }

  /**
   * VCP's StartTransaction resHandler starts its own 15 s MeterValues timer in kWh; this script sends its
   * own at METER_INTERVAL_MS, so that timer is stopped. The transaction stays in the TransactionManager, so
   * a RemoteStopTransaction from the CSMS still works.
   */
  private silenceBuiltInMeterValues(transactionId: number) {
    const transaction =
      this.vcp?.transactionManager.transactions.get(transactionId);
    if (transaction?.meterValuesTimer) {
      clearInterval(transaction.meterValuesTimer);
      transaction.meterValuesTimer = undefined;
    }
  }

  private energyWh(at: number): number {
    const seconds = (at - (this.sessionStartedAt ?? at)) / 1000;
    return Math.round((seconds * config.chargingPowerW) / 3600);
  }

  private sendMeterValues() {
    if (!this.booted || this.transactionId === undefined) {
      stats.meterValuesSkipped++;
      return;
    }
    const now = Date.now();
    const sent = this.trySend(
      meterValuesOcppMessage.request({
        connectorId: config.connectorId,
        transactionId: this.transactionId,
        meterValue: [
          {
            timestamp: new Date(now).toISOString(),
            sampledValue: [
              {
                value: String(this.energyWh(now)),
                context: "Sample.Periodic",
                measurand: "Energy.Active.Import.Register",
                unit: "Wh",
              },
              {
                value: String(config.chargingPowerW),
                context: "Sample.Periodic",
                measurand: "Power.Active.Import",
                unit: "W",
              },
            ],
          },
        ],
      }),
    );
    if (sent) {
      stats.meterValuesSent++;
    } else {
      stats.meterValuesSkipped++;
    }
  }

  /** Returns whether the StopTransaction went out now (false: offline, it goes out after reconnect). */
  private endSession(): boolean {
    clearInterval(this.timers.meter);
    clearTimeout(this.timers.sessionEnd);
    this.stopAt = Date.now();
    if (this.booted && this.sendStop()) {
      return true;
    }
    warn(
      `[${this.id}] session ended while offline, StopTransaction will go out after reconnect`,
    );
    return false;
  }

  /** Fire and forget: the session counts as stopped as soon as the Stop is sent. Returns whether it was sent. */
  private sendStop(): boolean {
    if (this.transactionId === undefined || this.stopAt === undefined) {
      return false;
    }
    const meterStop = this.energyWh(this.stopAt);
    // Set before sending, so onSend can tell this Stop from one VCP sends on the CSMS's request.
    this.phase = "stopped";
    const sent = this.trySend(
      stopTransactionOcppMessage.request({
        transactionId: this.transactionId,
        idTag: config.idTag,
        meterStop,
        timestamp: new Date(this.stopAt).toISOString(),
        reason: "Local",
      }),
    );
    if (!sent) {
      // Lost the connection between the check and the send: retry after reconnect.
      this.phase = "charging";
      return false;
    }
    stats.stopsSent++;
    markStop();
    log(
      `[${this.id}] ■ StopTransaction sent, transactionId=${this.transactionId}, meterStop=${meterStop} Wh`,
    );
    onStationDone();
    return true;
  }

  private fail(reason: string) {
    if (this.isDone || this.phase === "charging") {
      return;
    }
    this.phase = "failed";
    this.failReason = reason;
    warn(`[${this.id}] ✗ failed: ${reason}`);
    this.shutdown();
    this.resolveStartOutcome?.("failed");
    onStationDone();
  }

  // --- VCP events ---

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private onCallResult(call: OcppCall<any>, result: OcppCallResult<any>) {
    if (call.action === "BootNotification") {
      if (result.payload.status === "Accepted") {
        this.onBootAccepted();
        return;
      }
      const retryMs = Math.max(5, result.payload.interval ?? 0) * 1000;
      clearTimeout(this.timers.boot);
      warn(
        `[${this.id}] BootNotification ${result.payload.status}, retrying in ${retryMs} ms`,
      );
      this.timers.boot = setTimeout(() => this.sendBoot(), retryMs);
      return;
    }
    if (
      call.action === "StartTransaction" &&
      call.messageId === this.startMessageId
    ) {
      this.onStartResult(result.payload);
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private onCallError(error: OcppCallError<any>) {
    if (error.messageId === this.startMessageId) {
      this.fail(
        `StartTransaction CallError ${error.errorCode}: ${error.errorDescription}`,
      );
      return;
    }
    warn(
      `[${this.id}] CallError ${error.errorCode} (${error.errorDescription}) for messageId=${error.messageId}`,
    );
  }

  /** Catches a StopTransaction VCP sends by itself, e.g. after a RemoteStopTransaction from the CSMS. */
  // biome-ignore lint/suspicious/noExplicitAny: ocpp types
  private onSend(call: OcppCall<any>) {
    if (
      call.action === "StopTransaction" &&
      this.phase === "charging" &&
      call.payload.transactionId === this.transactionId
    ) {
      clearInterval(this.timers.meter);
      clearTimeout(this.timers.sessionEnd);
      this.phase = "stopped";
      stats.stopsByCsms++;
      markStop();
      log(
        `[${this.id}] ■ session stopped by the CSMS (transactionId=${this.transactionId})`,
      );
      onStationDone();
    }
  }

  private clearAllTimers() {
    clearTimeout(this.timers.connect);
    clearTimeout(this.timers.reconnect);
    clearTimeout(this.timers.boot);
    clearTimeout(this.timers.startTimeout);
    clearTimeout(this.timers.sessionEnd);
    clearInterval(this.timers.meter);
  }
}

// --- run ---

const stations: Station[] = [];
let rampDone = false;
let exiting = false;

function countBy(predicate: (s: Station) => boolean) {
  return stations.filter(predicate).length;
}

function progressLine(): string {
  const phases: Phase[] = [
    "connecting",
    "starting",
    "charging",
    "stopped",
    "failed",
  ];
  const byPhase = phases
    .map((phase) => `${phase} ${countBy((s) => s.phase === phase)}`)
    .join(" | ");
  const offline = countBy(
    (s) => !s.isDone && s.phase !== "waiting" && !s.online,
  );
  return `${stations.length}/${totalStations} launched | ${byPhase} | offline ${offline} | reconnects ${stats.reconnects} | MeterValues ${stats.meterValuesSent}`;
}

function percentile(sorted: number[], p: number) {
  if (sorted.length === 0) {
    return 0;
  }
  return sorted[
    Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  ];
}

function printSummary() {
  const latencies = [...stats.startLatenciesMs].sort((a, b) => a - b);
  const avg = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : 0;
  const stopped = countBy((s) => s.phase === "stopped");
  const failed = stations.filter((s) => s.phase === "failed");
  const endedAt = Date.now();
  const at = (ms: number | undefined) =>
    ms === undefined
      ? "-"
      : `${isoSeconds(ms)} (t+${Math.round((ms - runStartedAt) / 1000)}s)`;
  // One minute of margin on both sides, so the panels show the baseline too.
  const grafanaFrom = runStartedAt - 60_000;
  const grafanaTo = endedAt + 60_000;
  const lines = [
    "",
    "──────── stress test summary ────────",
    `started:             ${at(runStartedAt)}`,
    `ramp-up done:        ${at(timeline.rampDoneAt)}`,
    `first stop:          ${at(timeline.firstStopAt)}`,
    `last stop:           ${at(timeline.lastStopAt)}`,
    `ended:               ${at(endedAt)}`,
    `duration:            ${elapsed()}`,
    `grafana range:       from=${grafanaFrom}&to=${grafanaTo} (UTC ${isoSeconds(grafanaFrom)} .. ${isoSeconds(grafanaTo)}, ±1 min)`,
    `stations:            ${stations.length}/${totalStations} launched`,
    `sessions stopped:    ${stopped} (by this script ${stats.stopsSent}, by the CSMS ${stats.stopsByCsms})`,
    `sessions failed:     ${failed.length}`,
    `StartTransaction:    avg ${avg} ms | p50 ${percentile(latencies, 50)} ms | p95 ${percentile(latencies, 95)} ms | max ${latencies[latencies.length - 1] ?? 0} ms (${latencies.length} responses)`,
    `connects:            ${stats.connects} (reconnects ${stats.reconnects})`,
    `MeterValues:         ${stats.meterValuesSent} sent, ${stats.meterValuesSkipped} skipped while offline`,
    `uncaught errors:     ${stats.uncaughtErrors}`,
  ];
  for (const station of failed.slice(0, 20)) {
    lines.push(`  ✗ ${station.id}: ${station.failReason}`);
  }
  if (failed.length > 20) {
    lines.push(`  … and ${failed.length - 20} more failed`);
  }
  lines.push("─────────────────────────────────────");
  console.log(lines.join("\n"));
}

function exitRun(code: number) {
  printSummary();
  for (const station of stations) {
    station.shutdown();
  }
  process.exit(code);
}

function onStationDone() {
  if (!rampDone || exiting || stations.some((s) => !s.isDone)) {
    return;
  }
  exiting = true;
  log(
    `all stations done, exiting in ${config.exitGraceMs} ms (waiting for the last responses)`,
  );
  setTimeout(() => {
    const allStopped = stations.every((s) => s.phase === "stopped");
    exitRun(allStopped && stations.length === totalStations ? 0 : 1);
  }, config.exitGraceMs);
}

function installProcessHandlers() {
  // One misbehaving station (e.g. a CallResult for an unknown messageId) must not end the whole run.
  process.on("uncaughtException", (error) => {
    stats.uncaughtErrors++;
    warn(`uncaught exception: ${error.stack ?? error}`);
  });
  process.on("unhandledRejection", (reason) => {
    stats.uncaughtErrors++;
    warn(`unhandled rejection: ${reason}`);
  });

  let interruptedAt: number | undefined;
  process.on("SIGINT", () => {
    if (interruptedAt !== undefined) {
      // Under `npx tsx` one Ctrl+C arrives twice: from the terminal (whole process group) and relayed by
      // the tsx parent. Only a Ctrl+C at least 1 s after the first one means "exit now".
      if (Date.now() - interruptedAt < 1000) {
        return;
      }
      exitRun(130);
    }
    interruptedAt = Date.now();
    exiting = true;
    rampDone = true;
    void stopAllAndExit();
  });
}

const formatMs = (ms: number) => {
  if (ms === 0) {
    return "0";
  }
  if (ms % 60_000 === 0) {
    return `${ms} ms (${ms / 60_000} min)`;
  }
  if (ms % 1000 === 0) {
    return `${ms} ms (${ms / 1000} s)`;
  }
  return `${ms} ms`;
};

function printConfig() {
  const auth = config.passwordTemplate
    ? `PASSWORD_TEMPLATE "${config.passwordTemplate.replace(/./g, (c, i) => (i < 3 ? c : "*"))}"`
    : config.password
      ? "PASSWORD (shared, hidden)"
      : "none";
  // Lower bound: each station waits for its StartTransaction before the next one, plus STAGGER_MS.
  const minRampS = Math.round(((totalStations - 1) * config.staggerMs) / 1000);
  const lines = [
    "",
    "──────── stress test parameters ────────",
    `config file:            ${configFile}`,
    `WS_URL:                 ${config.wsUrl}`,
    `stations:               ${totalStations} (${stationIds[0]} .. ${stationIds[totalStations - 1]})`,
    `pools:                  ${config.poolCount} x ${config.stationsPerPool}, from pool ${config.poolStart}, prefix "${config.idPrefix}"`,
    `auth:                   ${auth}`,
    `RFID_TAG / CONNECTOR:   ${config.idTag} / ${config.connectorId}`,
    `STAGGER_MS:             ${formatMs(config.staggerMs)} → ramp-up at least ~${minRampS} s`,
    `START_TIMEOUT_MS:       ${formatMs(config.startTimeoutMs)}`,
    `SESSION_DURATION_MS:    ${config.sessionDurationMs === 0 ? "0 (never stop, run until Ctrl+C)" : formatMs(config.sessionDurationMs)}`,
    `METER_INTERVAL_MS:      ${config.meterIntervalMs === 0 ? "0 (no MeterValues)" : formatMs(config.meterIntervalMs)} at ${config.chargingPowerW} W`,
    `CONNECT / BOOT timeout: ${formatMs(config.connectTimeoutMs)} / ${formatMs(config.bootTimeoutMs)}`,
    `reconnect delay:        ${formatMs(config.reconnectDelayMs)} .. ${formatMs(config.reconnectMaxDelayMs)}`,
    `STATUS_INTERVAL_MS:     ${config.statusIntervalMs === 0 ? "0 (off)" : formatMs(config.statusIntervalMs)}`,
    `STOP_STAGGER_MS:        ${formatMs(config.stopStaggerMs)}`,
    `EXIT_GRACE_MS:          ${formatMs(config.exitGraceMs)}`,
    `LOG_LEVEL:              ${process.env.LOG_LEVEL ?? "info"}`,
    "────────────────────────────────────────",
  ];
  console.log(lines.join("\n"));
}

/** Asks "Start? [y/N]"; only y / yes returns true. -y / --yes skips the question. */
async function confirmStart(): Promise<boolean> {
  if (assumeYes) {
    console.log("Start? [y/N] y (--yes)");
    return true;
  }
  if (!process.stdin.isTTY) {
    console.error(
      "stdin is not a terminal - cannot ask for confirmation. Pass -y to start without asking.",
    );
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    rl.close();
    console.log("\naborted");
    process.exit(130);
  });
  try {
    const answer = await rl.question("Start? [y/N] ");
    return ["y", "yes"].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

/** Ctrl+C: one StopTransaction every STOP_STAGGER_MS, so the CSMS gets no burst of Stops. */
async function stopAllAndExit() {
  const running = stations.filter((s) => s.phase === "charging");
  const etaS = Math.round((running.length * config.stopStaggerMs) / 1000);
  warn(
    `Ctrl+C: stopping ${running.length} running session(s), one every ${config.stopStaggerMs} ms (~${etaS} s) - Ctrl+C again to exit now`,
  );
  let sent = 0;
  for (const station of running) {
    if (station.stopNow()) {
      sent++;
      if (sent < running.length) {
        await delay(config.stopStaggerMs);
      }
    }
  }
  const offline = running.filter((s) => s.phase === "charging").length;
  log(
    `${sent} StopTransaction(s) sent${offline ? `, ${offline} station(s) offline - their Stop goes out if they reconnect in time` : ""}, exiting in ${config.exitGraceMs} ms`,
  );
  await delay(config.exitGraceMs);
  exitRun(130);
}

(async () => {
  if (totalStations === 0) {
    throw new Error(
      "No stations to launch: POOL_COUNT, STATIONS_PER_POOL and CP_COUNT must be at least 1",
    );
  }
  printConfig();
  if (!(await confirmStart())) {
    console.log("aborted - nothing was started");
    process.exit(0);
  }
  runStartedAt = Date.now();
  installProcessHandlers();
  log(`config file: ${configFile}`);
  log(
    `run started at ${isoSeconds(runStartedAt)} UTC (epoch ms ${runStartedAt})`,
  );
  log(
    `starting: ${totalStations} stations ${stationIds[0]} .. ${stationIds[totalStations - 1]} (${config.poolCount} pools x ${config.stationsPerPool}) → ${config.wsUrl}`,
  );
  log(
    `session ${config.sessionDurationMs} ms, MeterValues every ${config.meterIntervalMs} ms at ${config.chargingPowerW} W, stagger ${config.staggerMs} ms, start timeout ${config.startTimeoutMs} ms`,
  );

  const statusTimer =
    config.statusIntervalMs > 0
      ? setInterval(() => log(progressLine()), config.statusIntervalMs)
      : undefined;
  statusTimer?.unref();

  for (let i = 0; i < totalStations && !exiting; i++) {
    const id = stationIds[i];
    const station = new Station(id, `VCP-${id}`.slice(0, 25));
    stations.push(station);
    const outcome = await station.start();
    log(
      `[${station.id}] ${outcome} (${i + 1}/${totalStations}) | ${progressLine()}`,
    );
    if (i < totalStations - 1 && !exiting) {
      await delay(config.staggerMs);
    }
  }

  rampDone = true;
  timeline.rampDoneAt ??= Date.now();
  if (!exiting) {
    log(`ramp-up done | ${progressLine()}`);
  }
  onStationDone();
})();
