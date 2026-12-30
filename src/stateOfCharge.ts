/**
 * Battery state of charge of the simulated EV, reported with the periodic
 * meter values. Off unless EV_SOC_START is set: most stations, AC ones in
 * particular, never learn the battery level, and a CSMS should not see one
 * it would not get from such a charger.
 */
const DEFAULT_BATTERY_KWH = 60;

const readNumber = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

const batteryKwh = (): number => {
  const configured = readNumber("EV_BATTERY_KWH");
  return configured !== undefined && configured > 0
    ? configured
    : DEFAULT_BATTERY_KWH;
};

/** Whole percent after charging energyWh, or undefined when SoC is not simulated. */
export const stateOfChargePercent = (energyWh: number): number | undefined => {
  const start = readNumber("EV_SOC_START");
  if (start === undefined) {
    return undefined;
  }
  const charged = (energyWh / 1000 / batteryKwh()) * 100;
  return Math.round(Math.min(100, Math.max(0, start + charged)));
};
