import { expect, test } from "bun:test";
import { coalesce } from "../src/orchestrator/coalesce";

const busy = (ms: number) => {
  const t = performance.now();
  while (performance.now() - t < ms);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a chunk is applied at once while updates are fast", () => {
  const c = coalesce(20, 8);
  const got: string[] = [];
  c.add("a", "x", (t) => got.push(t));
  c.add("a", "y", (t) => got.push(t));
  expect(got).toEqual(["x", "y"]);
});

test("chunks are held after a slow apply, and joined per key", async () => {
  const c = coalesce(20, 8);
  const got: string[] = [];
  c.add("a", "1", (t) => {
    busy(15);
    got.push(t);
  });
  c.add("a", "2", (t) => got.push(t));
  c.add("a", "3", (t) => got.push(t));
  expect(got).toEqual(["1"]);
  await wait(60);
  expect(got).toEqual(["1", "23"]);
});

test("keys are applied in the order they arrived", () => {
  const c = coalesce(20, 8);
  const got: string[] = [];
  c.add("s", "0", () => busy(15));
  c.add("b", "B1", (t) => got.push("b" + t));
  c.add("a", "A1", (t) => got.push("a" + t));
  c.add("b", "B2", (t) => got.push("b" + t));
  c.flush();
  expect(got).toEqual(["bB1B2", "aA1"]);
});

test("flush applies held chunks and clears the timer", async () => {
  const c = coalesce(20, 8);
  const got: string[] = [];
  c.add("s", "0", () => busy(15));
  c.add("a", "x", (t) => got.push(t));
  c.flush();
  expect(got).toEqual(["x"]);
  await wait(50);
  expect(got).toEqual(["x"]);
});
