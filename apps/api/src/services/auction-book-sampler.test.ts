import { describe, expect, it } from "vitest";
import { parseBookSizes, sampleWindowAt, shanghaiDate } from "./auction-book-sampler";

describe("sampleWindowAt", () => {
  it("opens only inside the two auction windows on weekdays", () => {
    // 2026-12-11 is a Friday (Asia/Shanghai).
    expect(sampleWindowAt(new Date("2026-12-11T01:16:00.000Z"))?.kind).toBe("open"); // 09:16 +08
    expect(sampleWindowAt(new Date("2026-12-11T01:22:00.000Z"))?.kind).toBe("open"); // 09:22 +08
    expect(sampleWindowAt(new Date("2026-12-11T06:58:00.000Z"))?.kind).toBe("close"); // 14:58 +08
    expect(sampleWindowAt(new Date("2026-12-11T01:26:00.000Z"))).toBeNull(); // 09:26 +08
    expect(sampleWindowAt(new Date("2026-12-11T07:01:00.000Z"))).toBeNull(); // 15:01 +08
    // 2026-12-12 is a Saturday: no sampling.
    expect(sampleWindowAt(new Date("2026-12-12T01:16:00.000Z"))).toBeNull();
  });
});

describe("shanghaiDate", () => {
  it("uses the exchange's fixed +08:00 calendar", () => {
    expect(shanghaiDate(new Date("2026-12-10T23:30:00.000Z"))).toBe("2026-12-11");
  });
});

describe("parseBookSizes", () => {
  it("reads only the best bid/ask and never invents a size", () => {
    expect(
      parseBookSizes({
        bids: [{ price: 12.77, volume: 30_300 }],
        asks: [{ price: 12.79, volume: 41_000 }],
      }),
    ).toEqual({ bid1Price: 12.77, bid1Volume: 30_300, ask1Price: 12.79, ask1Volume: 41_000 });
    expect(parseBookSizes({ bids: [], asks: [] })).toEqual({
      bid1Price: null,
      bid1Volume: null,
      ask1Price: null,
      ask1Volume: null,
    });
    expect(parseBookSizes({ bids: [{ price: "12.77", volume: "bad" }] })).toEqual({
      bid1Price: null,
      bid1Volume: null,
      ask1Price: null,
      ask1Volume: null,
    });
  });
});
