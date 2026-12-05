import { describe, expect, it } from "vitest";
import { isConnectionNotReadyError, retryWhileNotReady } from "../../src/db/database.js";

const refused = () => Object.assign(new Error(""), { code: "ECONNREFUSED" });

describe("connection retry", () => {
  it("recognises 'database not reachable yet' errors, including pg's AggregateError", () => {
    expect(isConnectionNotReadyError(refused())).toBe(true);
    expect(isConnectionNotReadyError(Object.assign(new Error(""), { errors: [refused(), refused()] }))).toBe(true);
    expect(isConnectionNotReadyError(Object.assign(new Error("boom"), { code: "23505" }))).toBe(false);
    expect(isConnectionNotReadyError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
    expect(isConnectionNotReadyError(new Error("syntax error"))).toBe(false);
  });

  it("retries until the database is ready", async () => {
    let calls = 0;
    const result = await retryWhileNotReady(
      async () => {
        if (++calls < 3) throw refused();
        return "ok";
      },
      5,
      1,
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up after the attempts and rethrows the original error", async () => {
    let calls = 0;
    await expect(
      retryWhileNotReady(async () => (calls++, Promise.reject(refused())), 3, 1),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(calls).toBe(3);
  });

  it("never retries a real query error (could repeat a write)", async () => {
    let calls = 0;
    await expect(
      retryWhileNotReady(async () => (calls++, Promise.reject(Object.assign(new Error("dup"), { code: "23505" }))), 5, 1),
    ).rejects.toThrow("dup");
    expect(calls).toBe(1);
  });
});
