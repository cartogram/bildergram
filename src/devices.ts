// ============================================================
// Device registry & authentication (keep ids in sync with
// kindle/lib/devices.mjs, which holds each panel's size)
// Each Kindle sends its token (Worker secret named by
// tokenEnvKey) as `Access-Token` or `Authorization: Bearer`,
// and optionally its Wi-Fi MAC as `ID`.
// ============================================================

export interface DeviceConfig {
  /** Internal device identifier */
  id: string;
  /** Human-readable device name */
  name: string;
  /** Wi-Fi MAC address; must match the `ID` header when one is sent ("" = not checked yet) */
  macAddress: string;
  /** Name of the Worker secret holding this device's token */
  tokenEnvKey: string;
  /** What the Kindle is, for the admin page (written down by hand; the Kindle doesn't report it) */
  hardware: DeviceHardware;
}

export interface DeviceHardware {
  model: string;
  /** Only the prefix is on record: it tells the two apart, as they share a case */
  serialPrefix: string;
  firmware: string;
  display: string;
  /** The framebuffer, portrait, as the Kindle has it */
  framebuffer: string;
  ip: string;
  jailbreak: string;
}

export const DEVICES: DeviceConfig[] = [
  {
    id: "kindle_01",
    name: "Matt",
    macAddress: "74:75:48:81:93:FA",
    tokenEnvKey: "DEVICE_TOKEN_KINDLE_01",
    hardware: {
      model: "Kindle Paperwhite 3 (7th generation, 2015)",
      serialPrefix: "G090G1",
      firmware: "5.13.7",
      display: "6″ E Ink Carta, 300 ppi, 16 grays",
      framebuffer: "1072 × 1448, 8 bpp",
      ip: "192.168.0.93",
      jailbreak: "WinterBreak 2",
    },
  },
  {
    id: "kindle_02",
    name: "Fiona",
    macAddress: "00:BB:3A:9A:2B:24",
    tokenEnvKey: "DEVICE_TOKEN_KINDLE_02",
    hardware: {
      model: "Kindle Paperwhite 2 (6th generation, 2013)",
      serialPrefix: "90D4",
      firmware: "5.12.2.1.1",
      display: "6″ E Ink Carta, 212 ppi, 16 grays",
      framebuffer: "758 × 1024, 8 bpp (rows padded to 768)",
      ip: "192.168.0.198",
      jailbreak: "WinterBreak 2",
    },
  },
];

/** Look up a device by id. */
export function deviceById(id: string | null): DeviceConfig | undefined {
  return DEVICES.find((d) => d.id === id);
}

/** The device a request authenticates as, or null. */
export function authenticateDevice(request: Request, env: object): DeviceConfig | null {
  const accessToken = request.headers.get("Access-Token");
  const authHeader = request.headers.get("Authorization");
  const token = accessToken || (authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null);
  if (!token) return null;

  const deviceMac = request.headers.get("ID");
  for (const device of DEVICES) {
    const expected = (env as unknown as Record<string, unknown>)[device.tokenEnvKey];
    if (typeof expected !== "string" || !expected || token !== expected) continue;
    if (deviceMac && device.macAddress && deviceMac.toUpperCase() !== device.macAddress) continue;
    return device;
  }
  return null;
}
