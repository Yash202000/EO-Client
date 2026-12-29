// Code-quality ratchet: counts known problem types and compares them with
// code-health/baseline.json. See code-health/README.md.
//
//   node scripts/code-health.mjs count             print the current counts
//   node scripts/code-health.mjs check [base-ref]  fail if a counter went up
//   node scripts/code-health.mjs update            lower the baseline to the current counts
//   node scripts/code-health.mjs publish <dir>     update + add the counts to the dashboard in <dir>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = "code-health/baseline.json";
const CHART_DAYS = 30;

const COUNTERS = {
  any_types: 'Uses of the "any" type',
  lint_warnings: "Lint warnings (and errors)",
  hardcoded_colours: "Hard-coded colours",
  raw_html: "Raw HTML instead of UI kit",
};
const KEYS = Object.keys(COUNTERS);

/* ------------------------------ Counting ------------------------------ */

// The UI kit itself has to use the raw elements.
const UI_KIT = ["src/ui/", "src/components/ui/"];
// Elements that have a UI kit component. <table> has none yet.
const RAW_ELEMENTS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "dialog",
]);
// Input types the UI kit does not cover.
const ALLOWED_INPUT_TYPES = new Set([
  "radio",
  "file",
  "hidden",
  "color",
  "range",
]);

const COLOUR = new RegExp(
  [
    // #fff, #ffffff, #ffffffff
    String.raw`(?<![&\w])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])`,
    // rgb(0, 0, 0), hsl(210 40% 96%), but not hsl(var(--primary))
    String.raw`(?<![\w-])(?:rgba?|hsla?|oklch|oklab)\(\s*[\d.]`,
    // Tailwind palette classes: bg-red-500, border-t-slate-200, text-white
    String.raw`(?<![\w-])(?:bg|text|border(?:-[trblxyse])?|ring(?:-offset)?|from|via|to|fill|stroke|shadow|outline|divide|accent|caret|decoration|placeholder)-` +
      String.raw`(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)(?![\w-])`,
  ].join("|"),
  "gi",
);
const countColours = (text) => text.match(COLOUR)?.length ?? 0;

function sourceFiles(dir) {
  return fs
    .readdirSync(path.join(dir, "src"), { recursive: true })
    .map((file) => `src/${file.split(path.sep).join("/")}`)
    .filter((file) => /\.(tsx?|css)$/.test(file));
}

function isRawElement(node) {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node))
    return false;
  const tag = node.tagName.getText();
  if (!RAW_ELEMENTS.has(tag)) return false;
  if (tag !== "input") return true;
  const type = node.attributes.properties.find(
    (attr) => ts.isJsxAttribute(attr) && attr.name.getText() === "type",
  )?.initializer;
  return !(
    type &&
    ts.isStringLiteral(type) &&
    ALLOWED_INPUT_TYPES.has(type.text)
  );
}

/** Counts per file: { any_types: { "src/App.tsx": 2 }, ... } */
async function count(dir) {
  const result = Object.fromEntries(KEYS.map((key) => [key, {}]));
  const add = (key, file, n) => {
    if (n > 0) result[key][file] = (result[key][file] ?? 0) + n;
  };

  for (const file of sourceFiles(dir)) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    if (file.endsWith(".css")) {
      // Custom properties (--primary: ...) are where the theme tokens are defined.
      const css = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/--[\w-]+\s*:[^;}]*/g, "");
      add("hardcoded_colours", file, countColours(css));
      continue;
    }
    const inKit = UI_KIT.some((prefix) => file.startsWith(prefix));
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) add("any_types", file, 1);
      else if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddleOrTemplateTail(node)
      )
        add("hardcoded_colours", file, countColours(node.text));
      else if (!inKit && isRawElement(node)) add("raw_html", file, 1);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  }

  const eslint = new ESLint({
    cwd: dir,
    overrideConfigFile: path.join(ROOT, "eslint.config.js"),
    concurrency: "auto",
  });
  for (const {
    filePath,
    warningCount,
    errorCount,
    messages,
  } of await eslint.lintFiles(["."])) {
    const file = path.relative(dir, filePath).split(path.sep).join("/");
    // A file that does not parse is not linted, so its count would be too low.
    const fatal = messages.find((message) => message.fatal);
    if (fatal) throw new Error(`${file}:${fatal.line} ${fatal.message}`);
    add("lint_warnings", file, warningCount + errorCount);
  }
  return result;
}

const totalsOf = (result) =>
  Object.fromEntries(
    KEYS.map((key) => [
      key,
      Object.values(result[key]).reduce((a, b) => a + b, 0),
    ]),
  );

/** Counts another commit, using the current rules. */
async function countRef(ref) {
  // Real path, because ESLint reports real paths and macOS links its temp folder.
  const tmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "code-health-")),
  );
  const dir = path.join(tmp, "base");
  git("worktree", "add", "--detach", dir, ref);
  try {
    return await count(dir);
  } finally {
    git("worktree", "remove", "--force", dir);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ------------------------------ Baseline ------------------------------ */

const git = (...args) =>
  execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
const toJSON = (value) => `${JSON.stringify(value, null, 2)}\n`;

function readBaseline(ref) {
  if (ref) {
    git("rev-parse", "--verify", `${ref}^{commit}`);
    try {
      return JSON.parse(git("show", `${ref}:${BASELINE}`));
    } catch (error) {
      // The base has no baseline yet in the PR that introduces it: use the local one.
      if (error instanceof SyntaxError) throw error;
    }
  }
  return JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE), "utf8"));
}

/** Lowers the baseline where the count dropped. It never raises it. */
function update(totals) {
  const exists = fs.existsSync(path.join(ROOT, BASELINE));
  const baseline = exists ? readBaseline() : {};
  for (const key of KEYS) {
    baseline[key] = Math.min(baseline[key] ?? Infinity, totals[key]);
    print(`${COUNTERS[key]}: count ${totals[key]}, baseline ${baseline[key]}`);
  }
  fs.writeFileSync(path.join(ROOT, BASELINE), toJSON(baseline));
  return baseline;
}

/* ------------------------------ Commands ------------------------------ */

/**
 * Fails when a counter is above the baseline. With a base ref, the limit is the
 * baseline committed there (so a PR cannot raise its own limit), and the files
 * that got worse are listed.
 */
async function check(base) {
  const baseline = readBaseline(base);
  const current = await count(ROOT);
  const totals = totalsOf(current);
  // Counting the base takes as long as counting the PR, so only do it when needed.
  const above = KEYS.some((key) => totals[key] > baseline[key]);
  const before = above && base ? await countRef(base) : null;
  const beforeTotals = before && totalsOf(before);

  let table =
    "## Code health\n\n| Counter | Baseline | This change | Difference | |\n|---|--:|--:|--:|---|\n";
  let details = "";
  let failed = 0;
  for (const key of KEYS) {
    const label = COUNTERS[key];
    const diff = totals[key] - baseline[key];
    let status = "✅";
    if (diff < 0) {
      status = "🎉 lower";
    } else if (diff > 0 && before && totals[key] <= beforeTotals[key]) {
      status =
        "⚠️ already above the baseline on the base branch, not caused by this change";
    } else if (diff > 0) {
      status = "❌ went up";
      failed++;
      details += `\n### ❌ ${label}: ${baseline[key]} → ${totals[key]} (+${diff})\n\n`;
      if (before) {
        const worse = Object.entries(current[key])
          .map(([file, now]) => ({
            file,
            now,
            added: now - (before[key][file] ?? 0),
          }))
          .filter(({ added }) => added > 0)
          .sort((a, b) => b.added - a.added || a.file.localeCompare(b.file));
        for (const { file, now, added } of worse)
          details += `- \`${file}\` +${added} (now ${now})\n`;
        if (process.env.GITHUB_ACTIONS) {
          const files = worse
            .map(({ file, added }) => `${file} (+${added})`)
            .join(", ");
          print(
            `::error title=Code health: ${label} went up by ${diff}::${files}`,
          );
        }
      } else {
        details +=
          "Pass a base ref to see which files got worse, e.g. `check origin/main`.\n";
      }
    }
    table += `| ${label} | ${baseline[key]} | ${totals[key]} | ${diff > 0 ? "+" : ""}${diff} | ${status} |\n`;
  }
  report(table + details);
  if (failed)
    throw new Error(
      `${failed} counter(s) went up; fix the new problems listed above`,
    );
}

/** Lowers the baseline, adds the counts to dir/history.json and redraws dir/README.md. */
async function publish(dir) {
  const totals = totalsOf(await count(ROOT));
  const baseline = update(totals);
  const historyFile = path.join(dir, "history.json");
  const history = fs.existsSync(historyFile)
    ? JSON.parse(fs.readFileSync(historyFile, "utf8"))
    : [];
  history.push({
    date: new Date().toISOString(),
    commit: git("rev-parse", "--short", "HEAD").trim(),
    counts: totals,
  });
  fs.writeFileSync(historyFile, toJSON(history));
  const page = dashboard(history, baseline);
  fs.writeFileSync(path.join(dir, "README.md"), page);
  report(page);
  for (const key of KEYS) {
    if (totals[key] > baseline[key])
      print(
        `::warning title=Code health::${COUNTERS[key]} is ${totals[key]}, above the baseline of ${baseline[key]}`,
      );
  }
}

function dashboard(history, baseline) {
  const first = history[0];
  const last = history.at(-1);
  // The state a week ago: the last entry that is at least 7 days old.
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const weekAgo = history.findLast((entry) => entry.date <= cutoff) ?? first;
  const trend = (diff) =>
    diff < 0 ? `🟢 ${diff}` : diff > 0 ? `🔴 +${diff}` : "0";

  let page = `# Frontend code health\n\nLast updated ${last.date} at commit \`${last.commit}\`. Generated by CI, do not edit.\n\n`;
  page += `| Counter | Now | Baseline | Past 7 days | Since ${first.date.slice(0, 10)} |\n|---|--:|--:|--:|--:|\n`;
  for (const key of KEYS) {
    const now = last.counts[key];
    page += `| ${COUNTERS[key]} | ${now} | ${baseline[key]} | ${trend(now - weekAgo.counts[key])} | ${trend(now - first.counts[key])} |\n`;
  }

  // One point per day: the last count of that day.
  const days = [
    ...new Map(
      history.map((entry) => [entry.date.slice(0, 10), entry]),
    ).values(),
  ].slice(-CHART_DAYS);
  if (days.length < 2)
    return `${page}\nCharts appear once there are counts from two different days.\n`;
  for (const key of KEYS) {
    const labels = days
      .map((entry) => `"${entry.date.slice(5, 10)}"`)
      .join(", ");
    const values = days.map((entry) => entry.counts[key]).join(", ");
    const title = COUNTERS[key].replaceAll('"', "");
    page += `\n\`\`\`mermaid\nxychart-beta\n  title "${title}"\n  x-axis [${labels}]\n  line [${values}]\n\`\`\`\n`;
  }
  return page;
}

function print(text) {
  process.stdout.write(`${text}\n`);
}

/** Prints markdown and, in GitHub Actions, adds it to the job summary. */
function report(markdown) {
  print(markdown);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === "count") print(toJSON(totalsOf(await count(ROOT))));
  else if (command === "check") await check(argument);
  else if (command === "update") update(totalsOf(await count(ROOT)));
  else if (command === "publish" && argument)
    await publish(path.resolve(argument));
  else
    throw new Error(
      "usage: code-health.mjs count | check [base-ref] | update | publish <dir>",
    );
} catch (error) {
  process.stderr.write(`code-health: ${error.stderr || error.message}\n`);
  process.exitCode = 1;
}
