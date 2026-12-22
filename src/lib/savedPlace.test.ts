import { describe, expect, it } from "vitest";
import { savePlace, takePlace } from "./savedPlace.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

describe("saved place", () => {
  it("is returned once, then forgotten", () => {
    const storage = memoryStorage();
    savePlace({ tab: "event" }, storage);
    expect(takePlace(storage)).toEqual({ tab: "event" });
    expect(takePlace(storage)).toBeNull();
  });

  it("is ignored when it cannot be read or stored", () => {
    const storage = memoryStorage();
    storage.getItem = () => "{broken";
    expect(takePlace(storage)).toBeNull();
    storage.setItem = () => { throw new Error("full"); };
    expect(() => savePlace({}, storage)).not.toThrow();
  });
});
