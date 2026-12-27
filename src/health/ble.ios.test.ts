// The Bluetooth controller on iOS: no dialog before the person goes live, then a scan that also lists a band the phone
// already holds; a refusal shows as blocked.
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = new Map<string, string>();
const State = { Unknown: "Unknown", Resetting: "Resetting", Unsupported: "Unsupported", Unauthorized: "Unauthorized", PoweredOff: "PoweredOff", PoweredOn: "PoweredOn" };
let created = 0;
let state = State.Unknown;
let connected: { id: string; name: string | null; localName: string | null }[] = [];
const listeners = new Set<(s: string) => void>();
const answer = (s: string) => {
  state = s;
  [...listeners].forEach((l) => l(s));
};
const openSettings = vi.fn(async () => {});
const startDeviceScan = vi.fn(async () => {});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => storage.get(k) ?? null,
    setItem: async (k: string, v: string) => void storage.set(k, v),
    removeItem: async (k: string) => void storage.delete(k),
  },
}));
vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Linking: { openSettings },
  PermissionsAndroid: {},
  Platform: { OS: "ios", Version: "27.2" },
}));
vi.mock("../../modules/pulse-bt", () => ({ bondedDevices: () => [] }));
vi.mock("react-native-ble-plx", () => ({
  State,
  ScanMode: {},
  BleErrorCode: {},
  BleManager: class {
    constructor() {
      created++;
    }
    onStateChange(l: (s: string) => void) {
      listeners.add(l);
      return { remove: () => listeners.delete(l) };
    }
    state = async () => state;
    connectedDevices = async () => connected;
    startDeviceScan = startDeviceScan;
    stopDeviceScan = async () => {};
  },
}));

async function controller() {
  vi.resetModules();
  const { liveBle } = await import("./ble");
  liveBle.start();
  await vi.waitFor(() => expect(liveBle.getSnapshot().loaded).toBe(true));
  return liveBle;
}

beforeEach(() => {
  storage.clear();
  listeners.clear();
  created = 0;
  state = State.Unknown;
  connected = [];
  vi.clearAllMocks();
});

describe("live heart rate on iOS", () => {
  it("does not touch Bluetooth until the person goes live", async () => {
    const ble = await controller();
    expect(created).toBe(0);
    expect(ble.getSnapshot()).toMatchObject({ status: "unauthorized", permission: "needed" });
  });

  it("scans once allowed, and lists a band the phone is already connected to", async () => {
    connected = [
      { id: "A", name: "Fitbit Air", localName: null },
      { id: "B", name: "Headphones", localName: null },
    ];
    const ble = await controller();
    const scan = ble.scan();
    await vi.waitFor(() => expect(created).toBe(1));
    answer(State.PoweredOn);
    await scan;
    await vi.waitFor(() => expect(ble.getSnapshot().status).toBe("scanning"));
    expect(ble.getSnapshot().found.map((d) => [d.id, d.paired])).toEqual([["A", true]]);
    expect(startDeviceScan).toHaveBeenCalledTimes(1);
    ble.stopScan();
  });

  it("shows a refusal as blocked, and then opens Settings", async () => {
    const ble = await controller();
    const asked = ble.requestPermission();
    await vi.waitFor(() => expect(created).toBe(1));
    answer(State.Unauthorized);
    expect(await asked).toBe("blocked");
    expect(ble.getSnapshot().status).toBe("unauthorized");
    await ble.requestPermission();
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  it("starts without asking again on the next opening", async () => {
    storage.set("pulse.ble.iosAsked", "1");
    state = State.PoweredOn;
    const ble = await controller();
    expect(created).toBe(1);
    expect(ble.getSnapshot()).toMatchObject({ status: "idle", permission: "granted" });
  });
});
