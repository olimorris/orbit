# Spike: agents that outlive a reload

Throwaway code for [ADR 0019](../../docs/adr/0019-keep-agents-in-a-supervisor-across-a-reload.md). Delete it once the supervisor is built.

- `supervisor.ts` holds a Claude and a Codex session and buffers their updates until they're acked
- `client.ts` stands in for the reloadable part
- `run.ts` starts both, SIGKILLs the first client mid-turn, reconnects 15 seconds later, tries a second client, then SIGKILLs the supervisor
- `wire.ts` is the framing

## Run it

Needs Claude and Codex logged in, with quota. It takes about a minute and spends a few thousand tokens. The agents run in a fresh folder under `/tmp`.

```sh
bun install
bun scripts/spike/run.ts
```

It worked for an agent when `[run]` says it `is mid-turn`, its lines after reconnecting are marked `BUFFERED` then `live`, and it ends with `done: "end_turn"`.

## One real run

8 Dec 2026, Bun 1.4.5, claude-agent-acp 0.114.0 (model `haiku`), codex-acp 2.13.0.

**Claude passed. Codex did not run a long turn: its API key was out of quota.** `codex exec` failed the same way outside the spike. So the Codex mid-turn kill wasn't checked, because the API key was out of quota. The build tasks must check it before relying on it.

```
$ bun scripts/spike/run.ts
[supervisor] claude session d30268d8-61ae-4b42-a729-f186977ac6b5 on pid 64584
[supervisor] codex session 01a254e7-f734-76c2-92e4-1cf5fccc5a5b on pid 64779
[supervisor] listening pid 64548 adapters 64584 64779
[supervisor] client connected, replaying 0 buffered events
[client start 64995] welcome: sessions claude, codex, 0 buffered
[supervisor] claude accepted the prompt
[client start 64995] #1 live     claude state: "running"
[client start 64995] #2 live     codex state: "running"
[supervisor] codex accepted the prompt
[client start 64995] #3 live     codex text: "Quota exceeded. Check your plan and billing details.\n\n"
[client start 64995] #4 live     codex done: "error"
[client start 64995] #5 live     claude tool: "Terminal pending"
[run] claude is mid-turn
[run] codex had ALREADY FINISHED: not mid-turn
[run] SIGKILL the client
[supervisor] client gone, buffering
[run] reconnecting after 15s
[supervisor] client connected, replaying 10 buffered events
[client resume 67745] welcome: sessions claude, codex, 10 buffered
[client resume 67745] codex had finished before this client connected
[client resume 67745] #6 BUFFERED claude tool: "bun -e \"await Bun.sleep(5000)\""
[client resume 67745] #7 BUFFERED claude tool: "toolu_01Two9QYexauaBVhoDBc74qA"
[client resume 67745] #8 BUFFERED claude tool: "toolu_01Two9QYexauaBVhoDBc74qA completed"
[client resume 67745] #9 BUFFERED claude tool: "Terminal pending"
[client resume 67745] #10 BUFFERED claude tool: "echo while-down"
[client resume 67745] #11 BUFFERED claude tool: "toolu_012UX8pgPqouenvJHXfPoTBy"
[client resume 67745] #12 BUFFERED claude tool: "toolu_012UX8pgPqouenvJHXfPoTBy completed"
[client resume 67745] #13 BUFFERED claude tool: "Terminal pending"
[client resume 67745] #14 BUFFERED claude tool: "bun -e \"await Bun.sleep(25000)\""
[client resume 67745] #15 BUFFERED claude tool: "toolu_011t8juAzWFoj5Y3hcs16iFK"
[client second 67792] refused: another client is connected
[client resume 67745] #16 live     claude tool: "toolu_011t8juAzWFoj5Y3hcs16iFK completed"
[client resume 67745] #17 live     claude text: "DONE claude"
[client resume 67745] #18 live     claude done: "end_turn"
[client resume 67745] claude said since reconnecting: "DONE claude"
[client resume 67745] both turns finished
[supervisor] client gone, buffering
[run] SIGKILL the supervisor. Its children: 64584 64779
[run] adapter 64584 exited on its own
[run] adapter 64779 exited on its own
```

| | Claude | Codex |
| --- | --- | --- |
| Session held by the supervisor | yes | yes |
| Mid-turn when the client was killed | yes | **no**, the turn had ended with `Quota exceeded` |
| Events buffered while down | 10: three commands' tool updates | none, it had nothing left to send |
| After reconnect | the last command completed, `DONE claude`, `end_turn` | reported as already finished |
| Supervisor SIGKILLed | adapter exited on its own | adapter exited on its own |

A second client was refused while the new one was connected.
