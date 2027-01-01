import { basename } from "node:path";

/**
 * Finds which AppArmor profiles apply to a program, by reading the profile files. It only has to notice a profile, so
 * where it can't tell it says there is one, and Orbit then adds none.
 */

/** The words of a line, with quotes taken off and a comment dropped. A `{` that opens a block is a word of its own. */
function wordsOf(line: string): string[] {
  const words = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  const comment = words.findIndex((w) => w.startsWith("#") && !/^#include/.test(w));
  return (comment < 0 ? words : words.slice(0, comment)).flatMap((w) =>
    /.[){]\{$|^[^{]+\{$/.test(w) ? [w.slice(0, -1), "{"] : [w],
  );
}

/** Every value of each @{variable}, from all the files together. */
function variables(files: Map<string, string>) {
  const values = new Map<string, string[]>();
  for (const text of files.values())
    for (const line of text.split("\n")) {
      const m = /^\s*(@\{\w+\})\s*\+?=\s*(.*)$/.exec(line);
      if (m) values.set(m[1]!, [...(values.get(m[1]!) ?? []), ...wordsOf(m[2]!).map((w) => w.replace(/,$/, ""))]);
    }
  return values;
}

/** A path pattern as AppArmor reads it, as a regular expression. A variable with no known value matches anything. */
function pattern(glob: string, values: Map<string, string[]>, depth = 0): string {
  let out = "";
  for (let i = 0, open = 0; i < glob.length; i++) {
    const c = glob[i]!,
      variable = c === "@" ? /^@\{\w+\}/.exec(glob.slice(i))?.[0] : undefined;
    if (variable) {
      const known = depth < 8 ? values.get(variable) : undefined;
      out += known ? `(?:${known.map((v) => pattern(v, values, depth + 1)).join("|")})` : ".*";
      i += variable.length - 1;
    } else if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      out += "(?:";
      open++;
    } else if (c === "}" && open) {
      out += ")";
      open--;
    } else if (c === "," && open) out += "|";
    else if (c === "[" && glob.indexOf("]", i) > 0) {
      const end = glob.indexOf("]", i);
      out += glob.slice(i, end + 1);
      i = end;
    } else if (c === "\\" && i + 1 < glob.length) out += glob[++i]!.replace(/\W/, "\\$&");
    else out += c.replace(/[^\w/]/, "\\$&");
  }
  return out;
}

/** The profiles in these files that apply to one of the programs: by the path each is for, or by being named after it. */
export function attached(files: Map<string, string>, programs: string[]): { file: string; name: string }[] {
  const shared = variables(files),
    found: { file: string; name: string }[] = [];
  const applies = (glob: string, values: Map<string, string[]>) => {
    // A // left by a variable that ends in / is one /.
    try {
      const re = new RegExp(`^${pattern(glob, values).replace(/\/{2,}/g, "/")}$`);
      return programs.some((p) => re.test(p));
    } catch {
      return programs.some((p) => glob.includes(basename(p)));
    }
  };
  for (const [file, text] of files) {
    // Many files set the same variable, such as @{exec_path}, for their own profile.
    const values = new Map([...shared, ...variables(new Map([[file, text]]))]);
    let depth = 0,
      before: string[] = [];
    for (const line of text.split("\n")) {
      if (/^\s*@\{\w+\}\s*\+?=/.test(line)) continue;
      const words = wordsOf(line);
      let head: string[] = [];
      for (const word of words) {
        if (word === "{") {
          // A profile inside another applies only to what that one starts.
          if (!depth++) {
            const named = (head.length ? head : before).filter((w) => !/^(flags=|xattrs=|\()/.test(w));
            const [name = "", path = ""] = named[0] === "profile" ? named.slice(1) : named;
            const at = /^[/@{]/.test(path) ? path : name;
            if (/^[/@{]/.test(at) ? applies(at, values) : programs.some((p) => basename(p) === name))
              found.push({ file, name });
          }
          head = [];
        } else if (/^\}/.test(word)) {
          depth = Math.max(0, depth - 1);
          head = [];
        } else head.push(word);
      }
      if (words.length) before = head;
    }
  }
  return found;
}
