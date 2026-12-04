import { describe, expect, it } from "vitest";
import { assertValidImage, sniffImage } from "../src/core/images";
import { fixture } from "./helpers/nodeFs";

describe("image validation", () => {
  it("recognizes PNG, JPEG and WEBP by content", () => {
    expect(sniffImage(fixture("hero.png").bytes)?.mime).toBe("image/png");
    expect(sniffImage(fixture("hero.jpg").bytes)?.mime).toBe("image/jpeg");
    expect(sniffImage(fixture("hero.webp").bytes)?.mime).toBe("image/webp");
  });
  it("rejects GIF and text renamed to .png", () => {
    expect(() => assertValidImage("anim.gif", fixture("anim.gif").bytes)).toThrowError(/Unsupported/);
    expect(() => assertValidImage("fake.png", fixture("fake.png").bytes)).toThrowError(/Unsupported/);
  });
  it("rejects empty files", () => {
    expect(() => assertValidImage("e.png", new Uint8Array())).toThrowError(/Empty/);
  });
});
