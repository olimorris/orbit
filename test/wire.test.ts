import { expect, test } from "bun:test";
import { receiver, sender, type ClientMessage } from "../src/supervisor/wire.ts";

const messages: ClientMessage[] = [
  { kind: "hello", protocol: 1 },
  { kind: "session.prompt", req: 1, session: "s1", turn: "t1", text: "héllo 👋\nsecond line" },
  { kind: "ack", seq: 7 },
];
const bytes = (list: ClientMessage[]) => new TextEncoder().encode(list.map((m) => JSON.stringify(m) + "\n").join(""));

function collect() {
  const got: ClientMessage[] = [];
  return { got, receive: receiver<ClientMessage>((m) => got.push(m)) };
}

/** A socket that takes at most `room` bytes per write. */
function slowSocket(room: number) {
  const taken: number[] = [];
  return {
    taken,
    write(chunk: Uint8Array) {
      const part = chunk.subarray(0, room);
      taken.push(...part);
      return part.length;
    },
  };
}

test("the sender queues what write doesn't take and sends it on drain", () => {
  const socket = slowSocket(5);
  const out = sender<ClientMessage>(socket);
  for (const m of messages) out.send(m);
  const whole = bytes(messages);
  expect(socket.taken.length).toBeLessThan(whole.length);
  for (let drains = 0; socket.taken.length < whole.length && drains < whole.length; drains++) out.flush();
  expect(new Uint8Array(socket.taken)).toEqual(whole);
  const { got, receive } = collect();
  receive(new Uint8Array(socket.taken));
  expect(got).toEqual(messages);
});

test("the sender keeps everything while write takes nothing or the socket is closed", () => {
  let result = 0;
  const taken: number[] = [];
  const out = sender<ClientMessage>({
    write: (chunk) => (result === 1 ? (taken.push(...chunk), chunk.length) : result),
  });
  out.send(messages[0]!);
  result = -1;
  out.send(messages[1]!);
  result = 1;
  out.flush();
  expect(new Uint8Array(taken)).toEqual(bytes(messages.slice(0, 2)));
});

test("the receiver joins a message split across chunks", () => {
  const { got, receive } = collect();
  const all = bytes(messages.slice(0, 1));
  receive(all.subarray(0, 4));
  expect(got).toEqual([]);
  receive(all.subarray(4));
  expect(got).toEqual(messages.slice(0, 1));
});

test("the receiver splits several messages in one chunk", () => {
  const { got, receive } = collect();
  receive(bytes(messages));
  expect(got).toEqual(messages);
});

test("the receiver decodes a character split between chunks", () => {
  const all = bytes(messages);
  // Every split point, so each byte boundary inside é and 👋 is covered.
  for (let at = 1; at < all.length; at++) {
    const { got, receive } = collect();
    receive(all.subarray(0, at));
    receive(all.subarray(at));
    expect(got).toEqual(messages);
  }
});
