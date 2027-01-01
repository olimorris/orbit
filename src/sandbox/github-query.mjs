// Tells a GraphQL query from anything that could change something, for src/sandbox/github-writes.mjs. `gh` sends its reads as
// POSTs to /graphql, so the address alone doesn't say. It's plain JavaScript because node runs it beside srt.
//
// GitHub reads the request again after this does. So whatever two readers could take differently is refused, not guessed at.

/** The most of a body that's read. `gh`'s own are a few kilobytes. */
const MOST_BYTES = 256 * 1024;
const JSON_BODY = /^application\/json *(; *charset=utf-8 *)?$/i;
/** The headers that name another method than the request's own. */
const OTHER_METHOD = /^x-(http-)?method(-override)?$/;
/** All a query needs. A server may read more into another key, such as Rails' `_method`. */
const KEYS = new Set(["query", "variables", "operationName"]);

/** The body as text, or undefined when it's too long or isn't UTF-8. */
async function textOf(request) {
  if (!request.body) return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MOST_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}

/** The names of an object's own keys as they're written, twice for one that's there twice. The text is valid JSON. */
function keysOf(json) {
  const keys = [];
  let depth = 0;
  for (const [token, text, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")\s*(:?)|[{}[\]]/g)) {
    if (text === undefined) depth += token === "{" || token === "[" ? 1 : -1;
    else if (colon && depth === 1) keys.push(JSON.parse(text));
  }
  return keys;
}

/** One piece of a GraphQL document: what's skipped, a string, a name or a sign. */
const TOKEN =
  /[\s,]+|#[^\n\r]*|"(?:[^"\\\n\r]|\\(?:["\\/bfnrt]|u[0-9a-f]{4}))*"|[a-z_][a-z0-9_]*|-?[0-9][0-9.e+-]*|\.\.\.|[!$&()[\]{}:=@|]/iy;

/** Whether every operation in a GraphQL document is a query. */
export function isQuery(document) {
  // A block string and a control character are where one reader could see text and another a mutation.
  if (document.includes('"""') || /[^\t\n\r\P{Cc}]|[\u2028\u2029\ufeff]/u.test(document)) return false;
  let depth = 0,
    queries = 0,
    /** What the definition that's open began with. */ open;
  for (let at = 0; at < document.length; at = TOKEN.lastIndex) {
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(document)?.[0];
    if (!token) return false;
    if (/^[\s,#]/.test(token)) continue;
    if (depth === 0 && !open) {
      if (token !== "query" && token !== "fragment" && token !== "{") return false;
      if (token !== "fragment") queries++;
      open = token;
    }
    // A name for another kind of operation is never needed outside a selection.
    if (depth === 0 && /^(mutation|subscription)$/i.test(token)) return false;
    if ("([{".includes(token)) depth++;
    else if (")]}".includes(token) && --depth < 0) return false;
    if (depth === 0 && token === "}") open = undefined;
  }
  return depth === 0 && !open && queries > 0;
}

/** Whether a request to GitHub's /graphql can only read. Anything it can't read in full is a no. */
export async function onlyReads(request) {
  const { headers } = request;
  if (request.method !== "POST" || new URL(request.url).search) return false;
  if (headers.has("content-encoding") || !JSON_BODY.test(headers.get("content-type") ?? "")) return false;
  if ([...headers.keys()].some((name) => OTHER_METHOD.test(name))) return false;
  const text = await textOf(request);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body) || typeof body.query !== "string") return false;
  const keys = keysOf(text);
  return keys.every((k) => KEYS.has(k)) && new Set(keys).size === keys.length && isQuery(body.query);
}
