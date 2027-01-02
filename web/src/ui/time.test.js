import { describe, expect, it } from "vitest";
import { localStamp } from "./time.ts";

describe("localStamp", () => {
  it("reads a server time as UTC and shows it in the reader's zone (UTC in the tests)", () => {
    expect(localStamp("2026-12-29 08:09:00")).toBe("2026-12-29 08:09");
    expect(localStamp("2026-12-29T08:09:00.123Z")).toBe("2026-12-29 08:09");
    expect(localStamp("2026-12-29 13:39:00+05:30")).toBe("2026-12-29 08:09");
    expect(localStamp("2026-12-29 13:39:00+0530")).toBe("2026-12-29 08:09");
  });
  it("keeps a plain date, and says nothing for nothing", () => {
    expect(localStamp("2026-12-29")).toBe("2026-12-29");
    expect(localStamp(null)).toBe("");
    expect(localStamp("")).toBe("");
  });
});
