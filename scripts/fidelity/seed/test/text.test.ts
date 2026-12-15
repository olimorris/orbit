import { expect, test } from "bun:test";
import { capitalize } from "../src/text.ts";

test("capitalize upper-cases the first letter", () => {
  expect(capitalize("orbit")).toBe("Orbit");
  expect(capitalize("")).toBe("");
});
