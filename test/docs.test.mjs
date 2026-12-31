// The form of the pages in docs/, and every relative link of the documentation. External URLs are not checked.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const isPage = (name) => name.startsWith("docs/");

// The lines outside the frontmatter and the code blocks, also the blocks that are indented in a list.
function proseOf(text) {
  let fence = null;
  return text.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n").filter((line) => {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence === null) fence = mark ?? null;
    else if (mark?.startsWith(fence) && line.trim() === mark) return (fence = null);
    return fence === null;
  });
}

const headingsOf = (text) => proseOf(text).flatMap((line) => line.match(/^#{1,6}\s+(.*?)\s*$/)?.[1] ?? []);
// As GitHub makes it: only letters, numbers, `_`, `-` and spaces stay, and each space becomes a `-`.
const anchorOf = (heading) => heading.toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, "").replaceAll(" ", "-");
const withoutCode = (lines) => lines.map((line) => line.replace(/(`+).+?\1/g, "code")).join("\n");
const targetsOf = (matches) =>
  [...matches].map(([, target]) => target.replace(/^<(.*)>$/, "$1")).filter((target) => !/^[a-z][a-z\d+.-]*:/i.test(target));
// The target of each inline link and of each `[name]: target` line, to look for what is broken. What follows the target, such
// as a title, does not matter, and a link that is not complete is here too.
const linksOf = (text) => targetsOf(withoutCode(proseOf(text)).matchAll(/(?:\]\(|^ {0,3}\[(?!\^)[^\]\n]+\]:)\s*(<[^>\n]*>|[^)\s]+)/gm));
// The target of each link that a reader can surely follow: a complete inline link on one line, with a text. An image, an
// escaped bracket, a comment and a line with the indentation of a code block give none.
const workingLinksOf = (text) =>
  targetsOf(
    withoutCode(proseOf(text).filter((line) => !/^(?: {4}| {0,3}\t)/.test(line)))
      .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
      .matchAll(/(?<![!\\])\[(?=[^\]\n]*[^\]\s])(?:[^[\]\\\n]|\\.)+\]\([ \t]*(<[^<>\n]+>|[^\s<>()]+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)/g),
  );

function frontmatterProblems(text) {
  const block = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  if (block === undefined) return ["has no frontmatter"];
  const fields = block.split("\n").map((line) => line.match(/^(\w+):(?:\s+(.*?))?\s*$/) ?? [line, line]);
  // Empty quotes, a null and a comment are no text.
  const filled = (name) => fields.some(([, key, value = ""]) => key === name && !/^(?:(["'])\s*\1|~|null)?\s*(?:#.*)?$/i.test(value));
  const repeated = (name) => fields.filter(([, key]) => key === name).length > 1;
  return [
    ...["title", "description"].filter((name) => !filled(name)).map((name) => `has no ${name}`),
    ...["title", "description"].filter(repeated).map((name) => `has more than one ${name}`),
    ...fields.filter(([, key]) => !["title", "description"].includes(key)).map(([line]) => `has "${line}" in its frontmatter`),
  ];
}

/** What is wrong in `texts`, by path from the root. `exists` tells whether a file that is not among them is there. */
function findProblems(texts, exists = () => false) {
  const problems = [];
  const linked = new Set();
  for (const [name, text] of Object.entries(texts)) {
    const say = (what) => problems.push(`${name} ${what}`);
    const anchors = headingsOf(text).map(anchorOf);
    for (const anchor of new Set(anchors.filter((one, i) => anchors.indexOf(one) !== i))) say(`has two headings #${anchor}`);
    const fileOf = (target) => (/^(?:#|$)/.test(target) ? name : path.posix.join(path.posix.dirname(name), target.split("#")[0]));
    if (name === "README.md") workingLinksOf(text).forEach((target) => linked.add(fileOf(target)));
    for (const target of linksOf(text)) {
      const anchor = target.split("#")[1];
      const found = fileOf(target);
      if (isPage(name) && !isPage(found)) say(`links out of docs/: ${target}`);
      else if (!Object.hasOwn(texts, found) && !exists(found)) say(`links to a file that is not there: ${target}`);
      else if (anchor !== undefined && !headingsOf(texts[found] ?? "").map(anchorOf).includes(anchor)) say(`links to an anchor that is not there: ${target}`);
    }
    if (!isPage(name)) continue;
    frontmatterProblems(text).forEach(say);
    if (proseOf(text).some((line) => /^#\s/.test(line))) say("has a heading of the first level");
  }
  const missing = Object.keys(texts).filter((name) => isPage(name) && !linked.has(name));
  return [...problems, ...missing.map((name) => `README.md does not link to ${name}`)];
}

test("the documentation has no broken link, and each page has its form and is in README.md", async () => {
  const pages = (await readdir(path.join(ROOT, "docs"), { recursive: true })).filter((name) => name.endsWith(".md"));
  assert.ok(pages.length > 0, "docs/ has pages");
  const names = ["README.md", "AGENTS.md", ...pages.map((name) => path.posix.join("docs", ...name.split(path.sep)))];
  const texts = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(path.join(ROOT, name), "utf8")])));
  assert.deepEqual(findProblems(texts, (name) => existsSync(path.join(ROOT, name))), []);
});

test("the check reports each problem, and leaves examples in code alone", () => {
  const page = (body, fields = "title: A\ndescription: B") => `---\n${fields}\n---\n\n${body}\n`;
  const check = (body, fields) =>
    findProblems({ "README.md": "# Top\n\n[a](docs/a.md) [b](docs/x/b.md)\n", "docs/a.md": page(body, fields), "docs/x/b.md": page("## One `two`: three\n\n[a](../a.md)") });

  const example = "- item\n\n     ```md\n     # Title\n     [x](gone.md)\n     ```\n\n`[x](gone.md)`";
  assert.deepEqual(check(`[b](x/b.md#one-two-three) [self](#here) [titled](x/b.md#one-two-three "B") [out](https://example.com/gone.md "Out")\n\n## Here\n\n${example}`), []);

  const reports = [
    ["[x](gone.md)", "docs/a.md links to a file that is not there: gone.md"],
    ["[x](x/b.md#gone)", "docs/a.md links to an anchor that is not there: x/b.md#gone"],
    ["[x](#gone)", "docs/a.md links to an anchor that is not there: #gone"],
    ['[x](gone.md "See more")', "docs/a.md links to a file that is not there: gone.md"],
    ['[x](x/b.md#gone "Details")', "docs/a.md links to an anchor that is not there: x/b.md#gone"],
    ["[x](x/b.md#gone 'Details')", "docs/a.md links to an anchor that is not there: x/b.md#gone"],
    ["[x](gone.md (Details))", "docs/a.md links to a file that is not there: gone.md"],
    ["[x]( <gone.md> )", "docs/a.md links to a file that is not there: gone.md"],
    ["[x][y]\n\n[y]: gone.md", "docs/a.md links to a file that is not there: gone.md"],
    ["[x](../README.md)", "docs/a.md links out of docs/: ../README.md"],
    ["# Title", "docs/a.md has a heading of the first level"],
    ["## Same\n\n## Same", "docs/a.md has two headings #same"],
  ];
  for (const [body, problem] of reports) assert.deepEqual(check(body), [problem]);

  assert.deepEqual(check("Text.", "description: B"), ["docs/a.md has no title"]);
  assert.deepEqual(check("Text.", "title: A"), ["docs/a.md has no description"]);
  for (const empty of ["", ' ""', " ''", ' " "', " null", " # A"]) {
    assert.deepEqual(check("Text.", `title:${empty}\ndescription: B`), ["docs/a.md has no title"]);
    assert.deepEqual(check("Text.", `title: A\ndescription:${empty}`), ["docs/a.md has no description"]);
  }
  assert.deepEqual(check("Text.", 'title: "A"\ndescription: B'), []);
  assert.deepEqual(check("Text.", "title: A\ntitle: C\ndescription: B"), ["docs/a.md has more than one title"]);
  assert.deepEqual(check("Text.", "title: A\ndescription: B\norder: 1"), ['docs/a.md has "order: 1" in its frontmatter']);
  assert.deepEqual(findProblems({ "README.md": "# Top\n", "docs/a.md": "Text.\n" }), ["docs/a.md has no frontmatter", "README.md does not link to docs/a.md"]);
});

test("only a complete inline link in README.md counts as a link to a page", () => {
  const check = (body) => findProblems({ "README.md": `# Top\n\n${body}\n\nText (more).\n`, "docs/a.md": "---\ntitle: A\ndescription: B\n---\n\nText.\n" });
  for (const link of ["[A](docs/a.md)", "- [`a`](docs/a.md): text", '[A](docs/a.md "B")', "[A](docs/a.md 'B')", "[A](docs/a.md (B))", "[A]( <docs/a.md> )", "[A \\[b\\]](docs/a.md)"]) {
    assert.deepEqual(check(link), [], link);
  }
  for (const none of [
    "- [A](docs/a.md",
    "- [A](docs/a.md : text (more)",
    '[A](docs/a.md "B)',
    "[unused]: docs/a.md",
    "[](docs/a.md)",
    "[ ](docs/a.md)",
    "A](docs/a.md)",
    "[A] (docs/a.md)",
    "![A](docs/a.md)",
    "\\[A](docs/a.md)",
    "[A\\](docs/a.md)",
    "<!-- [A](docs/a.md) -->",
    "    [A](docs/a.md)",
    "`[A](docs/a.md)`",
    "```md\n[A](docs/a.md)\n```",
  ]) {
    assert.deepEqual(check(none), ["README.md does not link to docs/a.md"], none);
  }
});
