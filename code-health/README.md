# Code health ratchet

CI counts the problems below on every PR and compares them with `baseline.json`.
A PR may lower a count or keep it the same, but not raise it.

| Counter | What is counted |
|---|---|
| `any_types` | Every `any` type in `src`, including those hidden by `eslint-disable` |
| `lint_warnings` | ESLint warnings and errors from `npm run lint` |
| `hardcoded_colours` | Hex, `rgb()` and `hsl()` values and Tailwind palette classes (`bg-red-500`, `text-white`) in `src`. Use theme tokens such as `bg-primary` instead |
| `raw_html` | `<button>`, `<input>`, `<select>`, `<textarea>`, `<label>` and `<dialog>` outside `src/ui` and `src/components/ui` |

Not counted as raw HTML, because the UI kit has no component for them: `<table>` and
inputs of type `radio`, `file`, `hidden`, `color` and `range`.

## What happens in CI

- **On a PR**, the check fails if a counter is above the baseline on the target
  branch. The job summary shows which counter went up, by how much and in which files.
- **On a merge to main**, CI lowers `baseline.json` where a count dropped, and adds
  the counts to the dashboard: the README of the `code-health` branch.

If two PRs that pass on their own raise a count together, main ends up above the
baseline. Later PRs then get a warning instead of a failure, unless they add more.

## Running it locally

```bash
npm run code-health -- check origin/main   # what CI does
npm run code-health -- count               # current counts
```

The baseline is only ever lowered automatically. To raise it on purpose, for example
after adding a lint rule, edit `baseline.json` in a PR and have an admin merge it
over the failing check.

## Setup in GitHub

- Make **Code health ratchet** a required status check on `main`.
- If `main` does not accept direct pushes, add a `CODE_HEALTH_TOKEN` secret holding
  a token that is allowed to push to it. Otherwise CI cannot lower the baseline.
