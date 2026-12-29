// Reads the `## Agent hosts` table and returns the route declared for one role
// binding, or a specific reason to stop. The result only describes the table.

const BINDINGS = [
  "planner",
  "reviewer.plan",
  "arbiter.plan",
  "implementer",
  "reviewer.implementation",
  "arbiter.implementation",
];

const COLUMNS = { binding: "binding", host: "host", accountProfile: "account profile", model: "model", effort: "effort" };
const OBSOLETE_COLUMN = "client context";

/**
 * The whole table is validated, not only the requested row. When several checks
 * fail, the first one in the order below is returned, whatever the row order.
 *
 * @param {string} tableText Markdown text that contains the `## Agent hosts` section.
 * @param {{ binding: string }} request Exact role binding.
 * @returns {{ ok: true, route: { binding: string, host: string, accountProfile: string | null, model: string, effort: string } }
 *   | { ok: false, reason: string, message: string }}
 */
export function checkRoute(tableText, request) {
  if (request !== null && typeof request === "object" && Object.hasOwn(request, "context")) {
    return stop(
      "context-unsupported",
      'The "context" option is no longer supported; remove it and read "accountProfile" from the returned route instead.',
    );
  }
  const { binding } = request ?? {};

  if (isBlank(binding)) return stop("binding-missing", "No role binding was requested.");
  if (!BINDINGS.includes(binding)) {
    return stop("binding-unknown", `The requested binding "${binding}" is not one of: ${BINDINGS.join(", ")}.`);
  }

  const sections = findSections(tableText);
  const tables = sections.flatMap(findTables);
  if (sections.length === 0) return stop("table-missing", 'The text has no "## Agent hosts" section.');
  if (!tables.some((table) => table.rows.length > 0)) {
    return stop("table-missing", 'The "## Agent hosts" section has no table with rows.');
  }

  if (sections.length > 1) {
    return stop("table-invalid", `The text has ${sections.length} "## Agent hosts" sections; expected one.`);
  }
  if (tables.length > 1) {
    return stop("table-invalid", `The "## Agent hosts" section has ${tables.length} tables; expected one.`);
  }
  const problem = findTableProblem(tables[0]);
  if (problem) return stop("table-invalid", problem);

  const routes = readRoutes(tables[0]);

  const unknown = routes.find((route) => !BINDINGS.includes(route.binding));
  if (unknown) {
    return stop("table-binding-unknown", `The table declares "${unknown.binding}", which is not one of: ${BINDINGS.join(", ")}.`);
  }

  const duplicate = routes.find((route, i) => routes.findIndex((other) => other.binding === route.binding) !== i);
  if (duplicate) return stop("binding-duplicate", `The table declares "${duplicate.binding}" more than once.`);

  const filled = routes.filter((route) => route.accountProfile !== "");
  const blank = routes.filter((route) => route.accountProfile === "");
  if (filled.length > 0 && blank.length > 0) {
    return stop(
      "account-profile-incomplete",
      `The table declares an account profile on some rows, but not on: ${blank.map((r) => `"${r.binding}"`).join(", ")}. Fill every row with the same name, or leave every row blank.`,
    );
  }

  if (filled.length > 0) {
    const profiles = [...new Set(routes.map((route) => route.accountProfile))];
    if (profiles.length > 1) {
      return stop(
        "account-profile-mixed",
        `The table declares more than one account profile: ${profiles.map((p) => `"${p}"`).join(", ")}.`,
      );
    }
  }

  const route = routes.find((candidate) => candidate.binding === binding);
  if (!route) return stop("binding-not-declared", `The table has no row for "${binding}".`);

  return { ok: true, route: { ...route, accountProfile: route.accountProfile || null } };
}

function stop(reason, message) {
  return { ok: false, reason, message };
}

function isBlank(value) {
  return typeof value !== "string" || value.trim() === "";
}

// Each section is the list of lines below its heading, up to the next heading of the same or a higher level.
function findSections(text) {
  const sections = [];
  let current = null;
  for (const line of typeof text === "string" ? blankCodeBlocks(text.split(/\r?\n/)) : []) {
    if (/^## Agent hosts(\s+#+)?\s*$/.test(line)) sections.push((current = []));
    else if (/^##?(\s|$)/.test(line)) current = null;
    else current?.push(line);
  }
  return sections;
}

// Code, fenced or indented by four columns, is an example and not a declaration.
// Its lines become blank rather than disappear, so the tables around it stay
// separate. As in Markdown, a fence closes with at least as many of the same
// character, or at the end of the text. `indented: false` keeps indented lines,
// for text where they are nested list items.
export function blankCodeBlocks(lines, { indented: blankIndented = true } = {}) {
  let fence = null;
  return lines.map((line) => {
    if (fence) {
      const closing = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
      if (closing?.startsWith(fence)) fence = null;
      return "";
    }
    fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1] ?? null;
    const indented = blankIndented && /^( {4}| {0,3}\t)/.test(line);
    return fence || indented ? "" : line;
  });
}

// A table is a run of consecutive lines with pipes. Outer pipes are optional in
// Markdown, so a run without them counts only when it has a delimiter row; this
// keeps prose that merely contains a pipe from being read as a table.
function findTables(lines) {
  const runs = [[]];
  for (const line of lines.map((l) => l.trim())) {
    if (line.includes("|")) runs.at(-1).push(line);
    else if (runs.at(-1).length > 0) runs.push([]);
  }
  return runs
    .filter((run) => run.some((line) => line.startsWith("|") || isDelimiter(splitCells(line))))
    .map((run) => {
      const [header, ...rest] = run.map(splitCells);
      const delimiter = rest.length > 0 && isDelimiter(rest[0]) ? rest[0] : null;
      return { header, delimiter, rows: delimiter ? rest.slice(1) : rest };
    });
}

// An escaped pipe (`\|`) is cell content, not a separator.
function splitCells(line) {
  return line
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/^`|`$/g, "").trim().replaceAll("\\|", "|"));
}

function isDelimiter(cells) {
  return cells.every((cell) => /^:?-+:?$/.test(cell));
}

function columnNames(table) {
  return table.header.map((cell) => cell.toLowerCase());
}

function findTableProblem(table) {
  const names = columnNames(table);
  if (names.includes(OBSOLETE_COLUMN)) {
    return names.includes(COLUMNS.accountProfile)
      ? 'The table has both "Account profile" and the obsolete "Client context" column; remove the "Client context" column.'
      : 'The table uses the obsolete "Client context" column; rename it to "Account profile".';
  }
  for (const column of Object.values(COLUMNS)) {
    const count = names.filter((name) => name === column).length;
    if (count === 0) return `The table has no "${column}" column.`;
    if (count > 1) return `The table has ${count} "${column}" columns; expected one.`;
  }

  if (!table.delimiter) return "The table has no delimiter row below its header.";
  for (const row of [table.delimiter, ...table.rows]) {
    if (row.length !== names.length) {
      return `The row "${row.join(" | ")}" has ${row.length} cells; the header has ${names.length}.`;
    }
  }

  // An all-blank account profile column is allowed, and mixed blank/filled rows have their own reason.
  for (const row of table.rows) {
    for (const column of [COLUMNS.binding, COLUMNS.host, COLUMNS.model, COLUMNS.effort]) {
      if (row[names.indexOf(column)] === "") return `The row "${row.join(" | ")}" has an empty "${column}" cell.`;
    }
  }
  return null;
}

function readRoutes(table) {
  const names = columnNames(table);
  return table.rows.map((row) =>
    Object.fromEntries(Object.entries(COLUMNS).map(([field, column]) => [field, row[names.indexOf(column)]])),
  );
}
