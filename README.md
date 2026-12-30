# OCPP Virtual Charge Point

Simple, configurable, terminal-based OCPP Charging Station simulator written in Node.js with Schema validation.

## Watch our video introduction

[![VCP Video](https://img.youtube.com/vi/YsXjnk0mhfA/0.jpg)](https://www.youtube.com/watch?v=YsXjnk0mhfA)

## Prerequisites

- Node.js 12+

Run:

```bash
npm install
```

## Running VCP

Configure env variables:

```
WS_URL - websocket endpoint
CP_ID - ID of this VCP
PASSWORD - if used for OCPP Authentication, otherwise can be left blank
```

Optional:

```
TOKEN - token this station authorizes with, substituted into admin commands (see below)
DISABLE_METER_VALUES - set to "true" to stop sending periodic MeterValues for ongoing transactions
CONNECTORLESS_FLOW_CONNECTOR_ID - connector to use when a RemoteStartTransaction arrives without a connectorId
CONNECTORS - number of connectors this VCP reports (defaults to 1)
EVSES - number of EVSEs this VCP reports, 2.0.1 and 2.1 only (defaults to 1)
EV_SOC_START - battery state of charge (%) of the EV when a transaction starts; turns on SoC in the periodic meter values
EV_BATTERY_KWH - battery size used to grow the SoC with the energy charged (defaults to 60)
```

### Battery state of charge

Periodic meter values carry only the energy charged so far. Set `EV_SOC_START` to also send the EV's
state of charge (`SoC`, `Percent`, location `EV`) with every periodic sample, as a DC charger would.
It starts at `EV_SOC_START` and grows with the energy charged into a battery of `EV_BATTERY_KWH`,
stopping at 100%. Without `EV_SOC_START` no SoC is sent, as from most AC chargers.

The VCP charges at about 36 kW, so with the default 60 kWh battery the SoC grows by about 1% a minute;
a smaller `EV_BATTERY_KWH` makes it climb faster.

```bash
EV_SOC_START=20 EV_BATTERY_KWH=20 npx tsx index_16.ts
```

By default a `RemoteStartTransaction` without a `connectorId` is rejected.
Setting `CONNECTORLESS_FLOW_CONNECTOR_ID` makes the VCP accept it on that fixed connector instead.

### OCPP 1.2 (SOAP)

`index_12.ts` runs an OCPP 1.2 charge box: SOAP 1.2 over HTTP with WS-Addressing, WSDL generations
2010/08 and 2010/10. Each message the box sends is one HTTP POST to the CentralSystemService and is
answered in its HTTP response; messages go out one at a time, in order. Commands from the central
system arrive on the box's own ChargePointService and are answered in the HTTP response.

```
SOAP_CS_URL         - CentralSystemService URL (default http://localhost:8080/ocpp/CentralSystemService)
CP_ID               - chargeBoxIdentity
OCPP12_NS           - 2010_08 (default) or 2010_10
SOAP_SERVER_PORT    - port of the box's ChargePointService (default 9100)
SOAP_ADVERTISED_URL - ChargePointService URL the central system can reach, sent as wsa:From
                      (default http://localhost:<SOAP_SERVER_PORT>/ocpp/ChargePointService/<CP_ID>)
```

```bash
SOAP_CS_URL=http://central-system:8080/ocpp/CentralSystemService CP_ID=BOX-1 OCPP12_NS=2010_10 \
SOAP_ADVERTISED_URL=http://vcp:9100/ocpp/ChargePointService/BOX-1 npx tsx index_12.ts
```

Sends: BootNotification, Heartbeat, Authorize, StatusNotification (Available, Occupied, Faulted,
Unavailable - 1.2 has no Charging), StartTransaction, MeterValues (Wh, no transactionId),
StopTransaction, Firmware/DiagnosticsStatusNotification. Answers: RemoteStartTransaction
(`connectorId` only in 2010/10; otherwise `CONNECTORLESS_FLOW_CONNECTOR_ID`), RemoteStopTransaction,
UnlockConnector, Reset, ChangeAvailability, ChangeConfiguration (`HeartBeatInterval` changes the
heartbeat), ClearCache. Commands from another `chargeBoxIdentity` get an `IdentityMismatch` fault.
No Basic auth and no TLS client certificates. The admin API works as for the other versions.

`npm test` runs the codec and transport tests; set `OCPP12_WSDL_DIR` to a directory with the four
OCPP 1.2 WSDLs (`CentralSystemService-2010-08.wsdl`, ...) to also check the codec against them.

### Multiple connectors and EVSEs

`CONNECTORS` and `EVSES` make the VCP behave as a multi-connector station. On boot it sends an
`Available` `StatusNotification` for every connector, and a `ChangeAvailability` with
`Inoperative` reports `Unavailable` for every connector the request addresses.

In OCPP 1.6 there are no EVSEs, so only `CONNECTORS` applies: connectors are numbered
`1..CONNECTORS`, and a `ChangeAvailability` for connector `0` (the whole charge point) covers
all of them rather than only connector 1.

In 2.0.1 and 2.1 the two combine into `EVSES` x `CONNECTORS` connectors - `CONNECTORS` is the
number of connectors *per EVSE*, so `EVSES=2 CONNECTORS=2` reports `(1,1) (1,2) (2,1) (2,2)`.
How wide a `ChangeAvailability` fans out depends on how precisely it is addressed:

| Request | Reports `Unavailable` for |
| --- | --- |
| no `evse` | every connector of every EVSE |
| `evse.id` only | every connector of that EVSE |
| `evse.id` + `evse.connectorId` | that one connector |

Run OCPP 1.6:

```bash
npm start index_16.ts
```

Run OCPP 2.0.1:

```bash
npm start index_201.ts
```

When testing different configurations, you can create multiple `.env` files and pass the env file or the env file suffix as an argument, for example:

```bash
# uses .env
npm start .env index_16.ts
# uses .env if exists
npm start index_16.ts
# uses .env.production
npm start .env.production index_16.ts
# uses .env.production
npm start production index_16.ts
```

### Auto-restart

Normally, the VCP will exit after receiving the `Reset` message.
If you want to let the VCP re-establish the WS connection after receiving the `Reset` message, you can use the `npm start:auto-restart` command.

Example:
```bash
WS_URL=ws://localhost:3000 CP_ID=vcp_16_test npm run start:auto-restart index_16.ts

# ...
2026-03-06 09:55:51 info: Receive message ⬅️  [2,"248a82ba-58e3-4a3d-ae8f-74470add510f","Reset",{"type":"Hard"}]
2026-03-06 09:55:51 info: Responding with ➡️  [3,"248a82ba-58e3-4a3d-ae8f-74470add510f",{"status":"Accepted"}]
2026-03-06 09:55:51 info: Waiting for 3 seconds to close VCP...
2026-03-06 09:55:54 info: Closing VCP
2026-03-06 09:55:54 info: Auto-restart enabled. Closing old VCP...
2026-03-06 09:55:54 info: Waiting for 3 seconds...
2026-03-06 09:55:57 info: Starting new VCP
2026-03-06 09:55:57 info: Connecting... | {
  endpoint: 'ws://localhost:3000',
  chargePointId: 'vcp_16_test',
  ocppVersion: 'OCPP_1.6',
  basicAuthPassword: '123',
  adminPort: 9999
}
# ...
```

### Advanced stress test (OCPP 1.6)

`index_16_stress_advanced.ts` runs many stations at once (default 50 pools x 4 stations, ids `CS_1_1` .. `CS_50_4`),
each with one charging session. Stations ramp up one by one: the next connects only after the previous one's
StartTransaction is accepted, fails or times out. Each session sends MeterValues, stops after `SESSION_DURATION_MS`,
and survives disconnects (reconnect with backoff, re-boot, resume or send the pending Stop). Ctrl+C stops all
running sessions, staggered. At the end it prints a summary and exits with 0 only if every session was stopped.

```bash
cp stress.env.example .env.stress   # every setting, with comments
npx tsx index_16_stress_advanced.ts # reads .env.stress; shell variables win, e.g. CP_COUNT=4
```

## Example

```bash
> WS_URL=ws://localhost:3000 CP_ID=vcp_16_test npm start index_16.ts

2023-03-27 13:09:17 info: Connecting... | {
  endpoint: 'ws://localhost:3000',
  chargePointId: 'vcp_16_test',
  ocppVersion: 'OCPP_1.6',
  basicAuthPassword: 'password',
  adminWsPort: 9999
}
2023-03-27 13:09:17 info: Sending message ➡️  [2,"5fe44756-05e1-4065-9c91-11b456b55913","BootNotification",{"chargePointVendor":"Solidstudio","chargePointModel":"test","chargePointSerialNumber":"S001","firmwareVersion":"1.0.0"}]
2023-03-27 13:09:17 info: Sending message ➡️  [2,"aad8d05d-3a6b-4c51-a9fc-7275d4a6cbc3","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"Available"}]
2023-03-27 13:09:17 info: Receive message ⬅️  [3,"5fe44756-05e1-4065-9c91-11b456b55913",{"currentTime":"2023-03-27T11:09:17.883Z","interval":30,"status":"Accepted"}]
2023-03-27 13:09:17 info: Receive message ⬅️  [2,"658c8f5b-9f86-487f-91f8-1d656453978a","ChangeConfiguration",{"key":"MeterValueSampleInterval","value":"60"}]
2023-03-27 13:09:17 info: Responding with ➡️  [3,"658c8f5b-9f86-487f-91f8-1d656453978a",{"status":"Accepted"}]
2023-03-27 13:09:17 info: Receive message ⬅️  [2,"34fc4673-deff-48d3-bb8e-d94d75fa619a","GetConfiguration",{"key":["SupportedFeatureProfiles"]}]
2023-03-27 13:09:17 info: Responding with ➡️  [3,"34fc4673-deff-48d3-bb8e-d94d75fa619a",{"configurationKey":[{"key":"SupportedFeatureProfiles","readonly":true,"value":"Core,FirmwareManagement,LocalAuthListManagement,Reservation,SmartCharging,RemoteTrigger"},{"key":"ChargeProfileMaxStackLevel","readonly":true,"value":"99"},{"key":"HeartbeatInterval","readonly":false,"value":"300"},{"key":"GetConfigurationMaxKeys","readonly":true,"value":"99"}]}]
2023-03-27 13:09:17 info: Receive message ⬅️  [3,"aad8d05d-3a6b-4c51-a9fc-7275d4a6cbc3",{}]
2023-03-27 13:09:18 info: Receive message ⬅️  [2,"d7610ad2-63d0-470f-9bd9-6e47d5483429","SetChargingProfile",{"connectorId":0,"csChargingProfiles":{"chargingProfileId":30,"stackLevel":0,"chargingProfilePurpose":"ChargePointMaxProfile","chargingProfileKind":"Absolute","chargingSchedule":{"chargingRateUnit":"A","chargingSchedulePeriod":[{"startPeriod":0,"limit":10.0}]}}}]
2023-03-27 13:09:18 info: Responding with ➡️  [3,"d7610ad2-63d0-470f-9bd9-6e47d5483429",{"status":"Accepted"}]
2023-03-27 13:10:17 info: Sending message ➡️  [2,"79a41b2e-2c4a-4a65-9d7e-417967a8f95f","Heartbeat",{}]
2023-03-27 13:10:17 info: Receive message ⬅️  [3,"79a41b2e-2c4a-4a65-9d7e-417967a8f95f",{"currentTime":"2023-03-27T11:10:17.955Z"}]
```

## Executing Admin Commands

Some messages are automatically sent by the VCP, for example, `BootNotification` or `StartTransaction` and `StopTransaction`.
However, for Operations initiated by Charge Point (compare e.g. with OCPP 1.6, Chapter 4) one can send the messages using `admin` functionality.
VCP exposes a separate Websocket endpoint that will "proxy" all messages to Central System Websocket.
For example usage, see `admin/` folder.

```bash
npx tsx admin/v16/Authorize/authorize.ts
```

### Placeholders in admin commands

The commands in `admin/` are shared across charge points, so they cannot hardcode a station's token or know the id of a transaction that is already running.
Instead they send placeholders, which the VCP substitutes from its own state just before the message goes out.
Substitution happens in the VCP process — the admin command only proxies the payload to it — so `TOKEN` belongs in the env file the VCP was started with, not on the admin command:

| Placeholder | Substituted with |
| --- | --- |
| token `__TOKEN__` | the `TOKEN` env var |
| `transactionId` of `0` (or `"0"` in 2.0.1/2.1) | the id of the ongoing transaction |

Both are best-effort and never guess:

- A token other than `__TOKEN__` is sent as-is, so a command that spells out a real token keeps working. If `TOKEN` is not set, the placeholder is sent unchanged — the Central System then rejects a recognisable value instead of the command silently authorizing as someone else.
- A `transactionId` is only resolved when there is exactly one ongoing transaction. With none, or more than one, the `0` is sent unchanged and the Central System decides how to respond. Set `TRANSACTION_ID` to target a specific transaction.

```bash
# .env.platform-dev.my-station
WS_URL=ws://localhost:3000
CP_ID=my-station
TOKEN=AABBCCDD
```

```bash
# the station is started with that env file...
npm start platform-dev.my-station index_16.ts

# ...then the same commands work against any station: the transaction starts
# with that station's TOKEN and stops without its id having to be looked up
npx tsx admin/v16/Transaction/startTransaction.ts
npx tsx admin/v16/Transaction/stopTransaction.ts
```

### Remote start without a transaction

To test how a CSMS times out a remote start the station accepted but never followed with a transaction
(the driver did not plug in), arm the next remote start through the admin port:

```bash
curl -XPOST localhost:9999/remote-start/accept-without-transaction    # arm
curl -XDELETE localhost:9999/remote-start/accept-without-transaction  # disarm, if it was not used
```

The next `RemoteStartTransaction` (1.6) or `RequestStartTransaction` (2.0.1, 2.1) is answered `Accepted`, but no
`StartTransaction` / `TransactionEvent` follows and the connector stays free. Only that one request is affected;
later ones start transactions as usual. A request the VCP would reject anyway is still rejected and leaves it armed.

### Rejecting a remote start

To test how a CSMS handles a station that refuses a remote start, arm a rejection through the admin port:

```bash
curl -XPOST localhost:9999/remote-start/reject    # arm
curl -XDELETE localhost:9999/remote-start/reject  # disarm, if it was not used
```

The next `RemoteStartTransaction` (1.6) or `RequestStartTransaction` (2.0.1, 2.1) is answered `Rejected` and no
transaction starts. Only that one request is affected; later ones are answered as usual. It wins over "accept without
a transaction" when both are armed (the other stays armed). A request the VCP would reject anyway (connector busy,
no connector id) is rejected and leaves it armed. OCPP 1.2 is not covered.

---

## Contributing

### Bug Reports & Feature Requests

Please use the [issue tracker](https://github.com/solidstudiosh/ocpp-virtual-charge-point/issues) to report any bugs or file feature requests.

### Developing

We encourage contributions through pull requests and follow the standard "fork-and-pull" git workflow. Feel free to create a fork of the repository, make your changes, and submit a pull request for review. We appreciate your contributions!

1. Fork the repository on GitHub.
2. Clone the forked repository to your local machine.
3. Create a new branch for your changes.
4. Make your changes to the code and commit them to your local branch.
5. Push the changes to your forked repository on GitHub.
6. Create a new pull request on the original repository.
7. Wait for feedback and make any necessary changes.
8. Once your pull request has been reviewed and accepted, it will be merged into the original repository.

When creating your pull request, please include a clear description of the changes you have made, and any relevant context or reasoning behind those changes.
