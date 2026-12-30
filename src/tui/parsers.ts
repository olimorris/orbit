// Tree-sitter parsers Orbit downloads for a walkthrough's diffs and the chat's code blocks, when tui.downloadParsers is on.
// Only what's in `grammars` is ever downloaded, and a file is used only when its SHA-256 matches.
import { getDataPaths, TreeSitterClient } from "@opentui/core";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "../log.ts";

/**
 * A language's grammar: a tag in a GitHub repo, and the SHA-256 of its parser and highlight query as downloaded.
 * extraQuery is Orbit's own, added after the grammar's, so its groups win.
 */
export type Grammar = { repo: string; tag: string; wasm: string; highlights: string; extraQuery?: string };

/** By the filetype OpenTUI's pathToFiletype and infoStringToFiletype give. */
export const grammars: Readonly<Record<string, Grammar>> = {
  lua: {
    repo: "tree-sitter-grammars/tree-sitter-lua",
    tag: "v0.5.0",
    wasm: "df08a1704e504c70b8dba4a3e6f8e0c99a4fb94e1b1693d2969f53141d09f0d4",
    highlights: "d2625fb712357f86386878602d18845f9f3e90fee81f02a5ecd87be6512918d1",
  },
  python: {
    repo: "tree-sitter/tree-sitter-python",
    tag: "v0.25.0",
    wasm: "16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47",
    highlights: "a6708f209381618e2b398972c8f1ccd892f0c064eab35a2a3f911c3e22e79a7e",
    // The grammar tags these words @operator, which has no colour.
    extraQuery: `["and" "or" "not" "in" "is" "is not" "not in"] @keyword.operator\n`,
  },
  go: {
    repo: "tree-sitter/tree-sitter-go",
    tag: "v0.25.0",
    wasm: "9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7",
    highlights: "81182c986547eba7fa6316e82dfd621fb13b8fc89efac85432aee51a48ed0896",
  },
  rust: {
    repo: "tree-sitter/tree-sitter-rust",
    tag: "v0.24.2",
    wasm: "24c89bd9252255e4aebbcbd7d2d308bd92c86dd95a130fdc80efa49577b8d738",
    highlights: "0f0343107f14a7690157f51090a979eb8f8bfe4eada7c61763ddb4c54b1311d1",
  },
  ruby: {
    repo: "tree-sitter/tree-sitter-ruby",
    tag: "v0.23.1",
    wasm: "09a96427d7c72f0613ed470cd9812223fc4a91d6a9c025c0235cc6bd59ff96f4",
    highlights: "0858de9feece6dcd3408a541f995a34918d587ac2c552096026b0e47e2b332e6",
  },
  bash: {
    repo: "tree-sitter/tree-sitter-bash",
    tag: "v0.25.1",
    wasm: "8292919c88a0f7d3fb31d0cd0253ca5a9531bc1ede82b0537f2c63dd8abe6a7a",
    highlights: "b74220d954f485b7626d2b2b61f37b522e12eb1830803e388e57dd797dc99f11",
  },
  c: {
    repo: "tree-sitter/tree-sitter-c",
    tag: "v0.24.2",
    wasm: "83e8d7902b9d7f8c7c5cd4bd9acb5c7eb5faf42c09f85546b183964d3b5f48f9",
    highlights: "3378d854dda695b2b282b9468247524ed4271ef74af691033d2e36883379409c",
  },
  java: {
    repo: "tree-sitter/tree-sitter-java",
    tag: "v0.23.5",
    wasm: "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
    highlights: "576c0df8df0b116cd642140ddc508c01f9d3283582afd8581c1f35caf4d71386",
  },
  json: {
    repo: "tree-sitter/tree-sitter-json",
    tag: "v0.24.8",
    wasm: "d2119fb98d5912719b13f9458574f8608d2d29dfbe45f6be1f860ea1fe2a2405",
    highlights: "0511524465b56aed122580792254e68b6abbbfde7119f1d02b135acbe278233f",
  },
  yaml: {
    repo: "tree-sitter-grammars/tree-sitter-yaml",
    tag: "v0.7.2",
    wasm: "0a0e5ebcfeb0b2bf272d071396eeed107b2c4b2617b69d5959b13f78b357a4d6",
    highlights: "2fbfbbd5ca0928d0a7e09e59f8f2964b14a328a7ee0ce799270d9013dcce49a0",
  },
  html: {
    repo: "tree-sitter/tree-sitter-html",
    tag: "v0.23.2",
    wasm: "c48fcd82c7ea8bf943180088ba7f28c48b2bb5287874179168bf9d31e394cf85",
    highlights: "1ebb3811a8cdc054385b847a3aac6fbf7079faefd5b3dfab5bbad256cd5afdcf",
  },
  css: {
    repo: "tree-sitter/tree-sitter-css",
    tag: "v0.25.0",
    wasm: "8a23977fe271357cce6f254ef88c9bebf3854602d8046605aef6a45c02135c59",
    highlights: "23f7948a3817a0d06d7120158c3bee4ec5b58daa77e524985a4738b364db17b2",
  },
};

/** How long one file's download may take, in ms, before it counts as failed. */
const DOWNLOAD_MS = 60_000;

export type Highlighter = Pick<TreeSitterClient, "initialize" | "addFiletypeParser" | "highlightOnce">;
/** Gives the client that can highlight a filetype, once its parser is ready. Undefined when it isn't in the list or can't be had. */
export type Parsers = (filetype: string) => Promise<Highlighter | undefined>;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Writes a file whole or not at all, so another Orbit never reads half of one. */
async function writeWhole(path: string, bytes: Uint8Array | string) {
  const part = `${path}.${randomUUID()}.part`;
  try {
    await writeFile(part, bytes);
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}

/** Makes sure the file at path is the pinned one, and downloads it when it isn't. Throws when it can't be had. */
async function ensure(path: string, url: string, sum: string, get: typeof fetch) {
  const kept = await readFile(path).catch(() => undefined);
  if (kept && sha256(kept) === sum) return;
  log("tui", "parser_download", { url });
  const r = await get(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const got = sha256(bytes);
  if (got !== sum) throw new Error(`${url} has the checksum ${got}, not ${sum}`);
  await writeWhole(path, bytes);
}

/**
 * Parsers kept in `dir`, each downloaded the first time it's asked for. A language is tried once, so every diff and
 * code block that needs it shares one download, and one that failed waits for Orbit's next start. The parsers go to a client of their
 * own: one added to OpenTUI's shared client would also change how `<markdown>` draws code. Tests pass the options.
 */
export function createParsers(
  dir = join(homedir(), ".config/orbit/_assets"),
  opts: { list?: Readonly<Record<string, Grammar>>; fetch?: typeof fetch; client?: () => Highlighter } = {},
): Parsers {
  const list = opts.list ?? grammars;
  const asked = new Map<string, Promise<Highlighter | undefined>>();
  let client: Highlighter | undefined;

  const load = async (filetype: string, g: Grammar): Promise<Highlighter> => {
    const name = g.repo.slice(g.repo.indexOf("/") + 1);
    const folder = join(dir, `${name}-${g.tag}`);
    const wasm = join(folder, `${name}.wasm`),
      highlights = join(folder, "highlights.scm"),
      extra = join(folder, "orbit.scm");
    await mkdir(folder, { recursive: true });
    const get = opts.fetch ?? fetch;
    // Every file is settled before a failure counts, so none is still being written after it.
    const files = await Promise.allSettled([
      ensure(wasm, `https://github.com/${g.repo}/releases/download/${g.tag}/${name}.wasm`, g.wasm, get),
      ensure(
        highlights,
        `https://raw.githubusercontent.com/${g.repo}/${g.tag}/queries/highlights.scm`,
        g.highlights,
        get,
      ),
      g.extraQuery === undefined ? undefined : writeWhole(extra, g.extraQuery),
    ]);
    for (const f of files) if (f.status === "rejected") throw f.reason;
    client ??= opts.client?.() ?? new TreeSitterClient({ dataPath: getDataPaths().globalDataPath });
    await client.initialize();
    client.addFiletypeParser({
      filetype,
      wasm,
      queries: { highlights: g.extraQuery === undefined ? [highlights] : [highlights, extra] },
    });
    return client;
  };

  return (filetype) => {
    if (!Object.hasOwn(list, filetype)) return Promise.resolve(undefined);
    let ready = asked.get(filetype);
    if (!ready) {
      ready = load(filetype, list[filetype]!).catch(
        (e) => void log("tui", "parser_failed", { filetype, error: String(e) }),
      );
      asked.set(filetype, ready);
    }
    return ready;
  };
}
