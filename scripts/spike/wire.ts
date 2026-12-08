// Throwaway. Newline-delimited JSON over a Bun unix socket, shared by the supervisor and the client.

/** Bun's socket.write takes only what fits and drops nothing for you: keep the rest and send it on drain. */
export function sender(socket: { write(b: Uint8Array): number }) {
  let rest = Buffer.alloc(0);
  const flush = () => { if (rest.length) rest = rest.subarray(Math.max(0, socket.write(rest))); };
  return {
    send(message: object) { rest = Buffer.concat([rest, Buffer.from(JSON.stringify(message) + "\n")]); flush(); },
    flush,
  };
}

/** Splits incoming bytes into messages. Decodes across chunks, so a split character survives. */
export function receiver(onMessage: (m: any) => void) {
  const decoder = new TextDecoder();
  let buffer = "";
  return (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true });
    for (let i; (i = buffer.indexOf("\n")) >= 0; ) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line) onMessage(JSON.parse(line)); }
  };
}
