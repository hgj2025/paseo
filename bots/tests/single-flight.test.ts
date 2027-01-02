import { describe, expect, it } from "vitest";
import { SingleFlight } from "../server/single-flight";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("single flight", () => {
  it("answers overlapping asks for one key with one load", async () => {
    const flight = new SingleFlight<number>(2_500, () => 0);
    const load = deferred<number>();
    let loads = 0;
    const asks = [1, 2, 3].map(() => flight.run("all", () => { loads++; return load.promise; }));
    load.resolve(7);
    expect(await Promise.all(asks)).toEqual([7, 7, 7]);
    expect(loads).toBe(1);
  });

  it("keeps a result for the ttl, then loads again", async () => {
    let now = 0;
    const flight = new SingleFlight<number>(2_500, () => now);
    let loads = 0;
    const load = () => Promise.resolve(++loads);
    expect(await flight.run("all", load)).toBe(1);
    now = 2_499;
    expect(await flight.run("all", load)).toBe(1);
    now = 2_500;
    expect(await flight.run("all", load)).toBe(2);
  });

  it("loads separately per key and after clear", async () => {
    const flight = new SingleFlight<string>(2_500, () => 0);
    expect(await flight.run("bot:a", async () => "a")).toBe("a");
    expect(await flight.run("bot:b", async () => "b")).toBe("b");
    flight.clear();
    expect(await flight.run("bot:a", async () => "a2")).toBe("a2");
  });

  it("doesn't keep a failed load", async () => {
    const flight = new SingleFlight<number>(2_500, () => 0);
    await expect(flight.run("all", () => Promise.reject(new Error("busy")))).rejects.toThrow("busy");
    expect(await flight.run("all", async () => 3)).toBe(3);
  });
});
