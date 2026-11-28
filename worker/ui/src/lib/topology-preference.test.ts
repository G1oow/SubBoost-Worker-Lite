import { describe, expect, it } from "vitest";
import {
  parseTopologyPreference,
  readTopologyPreference,
  TOPOLOGY_BACKGROUND_STORAGE_KEY,
  writeTopologyPreference,
} from "./topology-preference";

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>();

  get length(): number {
    return this.data.size;
  }

  clear(): void {
    this.data.clear();
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

describe("parseTopologyPreference", () => {
  it("accepts the persisted flag and rejects everything else", () => {
    expect(parseTopologyPreference("1")).toBe(true);
    expect(parseTopologyPreference("0")).toBe(false);
    expect(parseTopologyPreference("true")).toBeNull();
    expect(parseTopologyPreference("")).toBeNull();
    expect(parseTopologyPreference(null)).toBeNull();
  });
});

describe("readTopologyPreference", () => {
  it("defaults to enabled when there is no stored choice and motion is allowed", () => {
    expect(readTopologyPreference(new MemoryStorage(), false)).toBe(true);
  });

  it("defaults to disabled when the user asked for reduced motion", () => {
    expect(readTopologyPreference(new MemoryStorage(), true)).toBe(false);
  });

  it("lets an explicit choice override the reduced-motion default", () => {
    const enabled = new MemoryStorage();
    writeTopologyPreference(true, enabled);
    expect(readTopologyPreference(enabled, true)).toBe(true);

    const disabled = new MemoryStorage();
    writeTopologyPreference(false, disabled);
    expect(readTopologyPreference(disabled, false)).toBe(false);
  });

  it("ignores corrupt values", () => {
    const storage = new MemoryStorage();
    storage.setItem(TOPOLOGY_BACKGROUND_STORAGE_KEY, "yes");
    expect(readTopologyPreference(storage, false)).toBe(true);
  });
});
