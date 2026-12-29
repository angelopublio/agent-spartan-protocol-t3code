import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRoute } from "../../src/route-check.mjs";

const HEADER = ["Binding", "Host", "Account profile", "Model", "Effort"];

const ROWS = {
  planner: ["planner", "Host A", "alpha", "model-a1", "high"],
  "reviewer.plan": ["reviewer.plan", "Host B", "alpha", "model-b1", "medium"],
  "arbiter.plan": ["arbiter.plan", "Host C", "alpha", "model-c1", "max"],
  implementer: ["implementer", "Host D", "alpha", "model-d1", "low"],
  "reviewer.implementation": ["reviewer.implementation", "Host E", "alpha", "model-e1", "none"],
  "arbiter.implementation": ["arbiter.implementation", "Host F", "alpha", "model-f1", "Extra High"],
};

const line = (cells) => `| ${cells.join(" | ")} |`;
const table = (rows, header = HEADER) => [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
const section = (...blocks) => ["## Agent hosts", ...blocks].join("\n\n") + "\n";
const without = (...bindings) => Object.values(ROWS).filter(([binding]) => !bindings.includes(binding));

const VALID = section(table(Object.values(ROWS)));
const BLANK = section(table(Object.values(ROWS).map((row) => row.with(2, ""))));

const check = (text, binding = "planner") => checkRoute(text, { binding });

function assertStop(result, reason, ...mentions) {
  assert.equal(result.ok, false);
  assert.equal(result.reason, reason, result.message);
  assert.equal("route" in result, false);
  for (const mention of mentions) assert.ok(result.message.includes(mention), `"${result.message}" does not name "${mention}"`);
}

for (const [binding, [, host, accountProfile, model, effort]] of Object.entries(ROWS)) {
  test(`resolves ${binding} to its declared route`, () => {
    assert.deepEqual(check(VALID, binding), { ok: true, route: { binding, host, accountProfile, model, effort } });
  });
}

test("resolves all-blank account profile column to accountProfile: null", () => {
  for (const [binding, [, host, , model, effort]] of Object.entries(ROWS)) {
    assert.deepEqual(check(BLANK, binding), { ok: true, route: { binding, host, accountProfile: null, model, effort } });
  }
  const backticks = section(table(Object.values(ROWS).map((row) => row.with(2, "``"))));
  assert.equal(check(backticks, "implementer").route.accountProfile, null);
});

test("accepts backticks, other column orders, extra columns, CRLF and surrounding content", () => {
  const header = ["Notes", "Effort", "MODEL", "Account profile", "Host", "Binding"];
  const rows = [["", "high", "`model-a1`", "`client-blue`", "Host A", "`planner`"]];
  const text = [
    "# Title",
    "Before | after.",
    section("Efforts are low | high.", table(rows, header), "### Detail", "More text."),
    "## Other",
    table([["x", "y"]], ["A", "B"]),
  ].join("\n");
  const route = { binding: "planner", host: "Host A", accountProfile: "client-blue", model: "model-a1", effort: "high" };
  assert.deepEqual(check(text), { ok: true, route });
  assert.deepEqual(check(text.replaceAll("\n", "\r\n")), { ok: true, route });
});

test("context-unsupported: rejects legacy context property even when it matches or is blank/undefined", () => {
  for (const context of ["alpha", "other", "", "  ", undefined, null]) {
    assertStop(checkRoute(VALID, { context, binding: "planner" }), "context-unsupported", "context", "remove");
    assertStop(checkRoute(BLANK, { context, binding: "planner" }), "context-unsupported", "context", "remove");
  }
});

test("binding-missing", () => {
  for (const binding of [undefined, null, "", "  "]) {
    assertStop(checkRoute(VALID, { binding }), "binding-missing");
  }
  assertStop(checkRoute(VALID), "binding-missing");
  assertStop(checkRoute(VALID, null), "binding-missing");
});

test("binding-unknown", () => {
  for (const binding of ["reviewer.impl", "arbiter.impl", "reviewer", "Planner", " planner", "constructor"]) {
    assertStop(check(VALID, binding), "binding-unknown", binding);
  }
});

test("table-missing", () => {
  for (const text of [
    undefined,
    "",
    table(Object.values(ROWS)),
    VALID.replace("## Agent hosts", "### Agent hosts"),
    section("No table here."),
    section(table([])),
    section(table([]), table([])),
    `${section("No table here.")}\n## Other\n\n${table(Object.values(ROWS))}`,
  ]) {
    assertStop(check(text), "table-missing");
  }
});

test("table-invalid: detects obsolete Client context header alone and alongside Account profile", () => {
  const oldHeader = ["Binding", "Host", "Client context", "Model", "Effort"];
  assertStop(check(section(table([ROWS.planner], oldHeader))), "table-invalid", "Client context", "rename", "Account profile");
  const mixedCaseOld = ["Binding", "Host", "  `CLIENT CONTEXT`  ", "Model", "Effort"];
  assertStop(check(section(table([ROWS.planner], mixedCaseOld))), "table-invalid", "Client context", "rename", "Account profile");

  const bothHeaders = ["Binding", "Host", "Account profile", "Client context", "Model", "Effort"];
  const bothRow = ["planner", "Host A", "alpha", "alpha", "model-a1", "high"];
  assertStop(check(section(table([bothRow], bothHeaders))), "table-invalid", "Client context", "remove");

  const extraColumnsOld = ["Notes", "Binding", "Host", "Client context", "Model", "Effort"];
  assertStop(check(section(table([["note", ...ROWS.planner]], extraColumnsOld))), "table-invalid", "Client context", "rename");
});

test("table-invalid: more than one section", () => {
  assertStop(check(`${VALID}\n${VALID}`), "table-invalid", "2");
  assertStop(check(`${VALID}\n${section("No table here.")}`), "table-invalid", "2");
});

test("table-invalid: two tables in one section with conflicting routes", () => {
  const first = table([ROWS.planner]);
  const conflicting = [["planner", "Host Z", "alpha", "model-z1", "low"]];
  assertStop(check(section(first, table(conflicting))), "table-invalid", "2 tables");
  assertStop(check(section(table(conflicting), first)), "table-invalid", "2 tables");

  const withoutOuterPipes = table(conflicting).replaceAll(/^\| | \|$/gm, "");
  assertStop(check(section(first, withoutOuterPipes)), "table-invalid", "2 tables");
});

test("table-missing: a fenced example is not a table", () => {
  for (const [open, close] of [["```", "```"], ["```md", "```"], ["~~~", "~~~~"], ["````", "```\n````"], ["```", ""]]) {
    assertStop(check(`${open}\n${VALID}${close}\n`), "table-missing");
    assertStop(check(section(`${open}\n${table([ROWS.planner])}\n${close}`)), "table-missing");
  }
});

test("table-missing: an indented code block is not a table", () => {
  for (const indent of ["    ", "\t", "  \t"]) {
    assertStop(check(section(table([ROWS.planner]).replace(/^/gm, indent))), "table-missing");
  }
  assert.equal(check(section(table([ROWS.planner]).replace(/^/gm, "   "))).ok, true);
});

test("table-invalid: a closing heading marker does not hide a second, conflicting section", () => {
  const closed = section(table([["planner", "Host Z", "alpha", "model-z1", "low"]])).replace("## Agent hosts", "## Agent hosts ##");
  assert.equal(check(closed).route.host, "Host Z");
  assertStop(check(`${VALID}\n${closed}`), "table-invalid", "2");
  assertStop(check(`${closed}\n${VALID}`), "table-invalid", "2");
});

test("table-invalid: a fenced heading does not hide a second, conflicting table", () => {
  const first = table([ROWS.planner]);
  const conflicting = table([["planner", "Host Z", "alpha", "model-z1", "low"]]);
  const fenced = "```\n## Example\n```";
  assertStop(check(section(first, fenced, conflicting)), "table-invalid", "2 tables");
  assertStop(check(section([first, fenced, conflicting].join("\n"))), "table-invalid", "2 tables");
});

test("an escaped pipe is part of its cell, not a separator", () => {
  const missingEffort = ["planner", "Host A", "alpha", "model-a1\\|high"];
  assertStop(check(section(table([missingEffort]))), "table-invalid", "4 cells");
  assertStop(check(section(table([missingEffort]).replace(/ \|$/, "\\|"))), "table-invalid", "4 cells");
  assert.equal(check(section(table([[...missingEffort, "high"]]))).route.model, "model-a1|high");
});

test("table-invalid: missing or repeated required column", () => {
  HEADER.forEach((name, i) => {
    const drop = (cells) => cells.filter((_, j) => j !== i);
    const repeat = (cells) => [...cells, cells[i]];
    assertStop(check(section(table([drop(ROWS.planner)], drop(HEADER)))), "table-invalid", name.toLowerCase());
    assertStop(check(section(table([repeat(ROWS.planner)], repeat(HEADER)))), "table-invalid", name.toLowerCase());
  });
});

test("table-invalid: cell count differs from the header", () => {
  assertStop(check(section(table([ROWS.planner, ROWS.implementer.slice(0, 4)]))), "table-invalid", "implementer");
  assertStop(check(section(table([ROWS.planner, [...ROWS.implementer, "extra"]]))), "table-invalid", "implementer");
  assertStop(check(section(`${table([ROWS.planner])}\nimplementer | Host D`)), "table-invalid", "implementer");
});

test("table-invalid: no delimiter row, so no row is silently dropped", () => {
  assertStop(check(section([HEADER, ROWS.planner, ROWS.implementer].map(line).join("\n"))), "table-invalid", "delimiter");
});

test("table-invalid: empty binding, host, model or effort", () => {
  for (const i of [0, 1, 3, 4]) {
    for (const empty of ["", "``"]) {
      const row = ROWS.implementer.with(i, empty);
      assertStop(check(section(table([ROWS.planner, row]))), "table-invalid", HEADER[i].toLowerCase());
    }
  }
});

test("table-binding-unknown", () => {
  for (const binding of ["reviewer.impl", "arbiter.impl", "Planner"]) {
    const row = [binding, "Host B", "alpha", "model-b1", "medium"];
    assertStop(check(section(table([ROWS.planner, row]))), "table-binding-unknown", binding);
  }
});

test("binding-duplicate, even when another binding is requested", () => {
  const text = section(table([...Object.values(ROWS), ROWS.implementer]));
  assertStop(check(text, "implementer"), "binding-duplicate", "implementer");
  assertStop(check(text, "planner"), "binding-duplicate", "implementer");
});

test("account-profile-incomplete: mix of blank and filled rows stops and names incomplete rows", () => {
  assertStop(
    check(section(table([ROWS.planner, ROWS.implementer.with(2, ""), ROWS["arbiter.plan"].with(2, "")]))),
    "account-profile-incomplete",
    "implementer",
    "arbiter.plan",
  );
  // Even when the blank row is an unused role and the requested role is filled.
  assertStop(
    check(section(table([ROWS.implementer, ROWS["arbiter.plan"].with(2, "")])), "implementer"),
    "account-profile-incomplete",
    "arbiter.plan",
  );
});

test("account-profile-mixed: conflicting names including case or unused row stops", () => {
  assertStop(check(section(table([ROWS.planner, ROWS.implementer.with(2, "beta")]))), "account-profile-mixed", "alpha", "beta");
  assertStop(check(section(table([ROWS.planner, ROWS.implementer.with(2, "Alpha")]))), "account-profile-mixed", "alpha", "Alpha");
  // Even when the conflict is in an unused role row.
  assertStop(
    check(section(table([ROWS.implementer, ROWS["reviewer.implementation"], ROWS["arbiter.plan"].with(2, "beta")])), "implementer"),
    "account-profile-mixed",
    "alpha",
    "beta",
  );
});

test("binding-not-declared: one arbiter never stands in for the other", () => {
  const pairs = [
    ["arbiter.plan", "arbiter.implementation"],
    ["arbiter.implementation", "arbiter.plan"],
  ];
  for (const [absent, present] of pairs) {
    const text = section(table(without(absent)));
    assertStop(check(text, absent), "binding-not-declared", absent);
    assert.equal(check(text, present).route.binding, present);
  }
});

test("combined failures return the first reason in order, whatever the row order", () => {
  const failures = [
    ["table-invalid", ["reviewer.plan", "", "alpha", "model-b1", "medium"]],
    ["table-binding-unknown", ["reviewer.impl", "Host B", "alpha", "model-b1", "medium"]],
    ["binding-duplicate", ROWS.planner],
    ["account-profile-incomplete", ROWS["arbiter.plan"].with(2, "")],
    ["account-profile-mixed", ROWS.implementer.with(2, "beta")],
  ];
  while (failures.length > 0) {
    const [reason] = failures[0];
    const rows = [ROWS.planner, ...failures.map(([, row]) => row)];
    assertStop(check(section(table(rows))), reason);
    assertStop(check(section(table(rows.toReversed()))), reason);
    failures.shift();
  }
});

test("request failures take their place before table validation", () => {
  const broken = section(table([ROWS.implementer, ROWS.implementer]));
  assertStop(checkRoute(broken, { context: "alpha", binding: "reviewer.impl" }), "context-unsupported");
  assertStop(checkRoute("", {}), "binding-missing");
  assertStop(check("", "reviewer.impl"), "binding-unknown");
});
