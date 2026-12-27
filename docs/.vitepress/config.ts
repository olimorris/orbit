import { existsSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type MarkdownRenderer } from "vitepress";

const repo = "https://github.com/olimorris/orbit";
const root = fileURLToPath(new URL("../..", import.meta.url));
const published = /^docs\/(index|guide\/[^/]+)\.md$/;

// A guide may link to a doc the site doesn't publish, such as ../findings.md. That link goes to the
// file on GitHub. A link to a file that doesn't exist is left alone, so the dead link check catches it.
function linkUnpublishedToGitHub(md: MarkdownRenderer) {
  md.core.ruler.push("unpublished-links", (state) => {
    const from = posix.dirname(posix.join("docs", state.env.relativePath ?? ""));
    for (const token of state.tokens.flatMap((block) => block.children ?? [])) {
      if (token.type !== "link_open") continue;
      const [, path, hash = ""] = /^([^#]*)(#.*)?$/.exec(token.attrGet("href") ?? "") ?? [];
      if (!path?.endsWith(".md") || /^([a-z]+:|\/)/i.test(path)) continue;
      const file = posix.join(from, path);
      if (published.test(file) || file.startsWith("../") || !existsSync(posix.join(root, file))) continue;
      token.attrSet("href", `${repo}/blob/main/${file}${hash}`);
    }
  });
}

const guide = (text: string, page: string) => ({ text, link: `/guide/${page}` });

export default defineConfig({
  lang: "en-GB",
  title: "Orbit",
  description: "Your software factory: each project shapes its own harness, agents build and review, code decides what merges.",
  // Only the home page and docs/guide/*.md are published.
  srcExclude: ["!(index).md", "!(guide)/**/*.md", "guide/*/**"],
  head: [["link", { rel: "icon", type: "image/svg+xml", href: "/orbit-mark.svg" }]],
  vite: { publicDir: "logo" },
  markdown: { config: linkUnpublishedToGitHub },
  themeConfig: {
    logo: { src: "/orbit-mark.svg", alt: "" },
    nav: [guide("Guides", "getting-started")],
    sidebar: [
      {
        text: "Start here",
        items: [
          guide("First run", "getting-started"),
          guide("How it works", "how-it-works"),
        ],
      },
      {
        text: "Use Orbit",
        items: [
          guide("The chat", "chat"),
          guide("Tasks and threads", "tasks-and-threads"),
          guide("The TUI", "tui"),
          guide("Keys", "keys"),
          guide("Autonomy", "autonomy"),
        ],
      },
      {
        text: "Set it up",
        items: [
          guide("Lifecycles", "lifecycles"),
          guide("Checks and hooks", "checks-and-hooks"),
          guide("Agents", "agents"),
          guide("Skills and tools", "skills-and-tools"),
          guide("Merging", "merging"),
        ],
      },
      {
        text: "Automate",
        items: [
          guide("Named workflows", "named-workflows"),
          guide("Headless", "headless"),
        ],
      },
      {
        text: "Look it up",
        items: [
          guide("Updating", "updating"),
          guide("Troubleshooting", "troubleshooting"),
          guide("Configuration", "configuration"),
          guide("Commands", "commands"),
        ],
      },
    ],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: repo }],
  },
});
