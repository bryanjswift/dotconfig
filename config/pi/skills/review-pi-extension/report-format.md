# Report format

The report has these sections, in this order. Within a section, entries are
sorted by identity.

```markdown
# pi extension reviews

Kept by the `review-pi-extension` skill in dotconfig
(`config/pi/skills/review-pi-extension/`). Grades use the scale in that
skill's `audit.md`.

## npm packages

## git packages

## Local extensions

## Rejected

## Removed
```

Each reviewed extension has one entry, holding its latest review:

```markdown
### <identity: npm package name, git: repository URL without the ref, or local path>

- **Reviewed:** <version, or full commit hash, or "local files"> on <YYYY-MM-DD>, from <the installed copy at <path> | a download>
- **Hashes:** <npm: `dist.integrity` | git: the full commit hash | local: the `sha256` and path of every file the review read>
- **Security:** <0.00> <label>. <what gives confidence; what detracts>
- **Correctness:** <0.00> <label>. <what gives confidence; what detracts>
- **Warnings:** <rejected before | changed after its review | differs from what was published> (leave out when there are none)

**Security findings**

- **<Inherent | Avoidable>:** <finding> (`<path>:<line>`). <one-clause justification>

**Correctness findings**

- <finding> (`<path>:<line>`)

**Configuration**

- <setting>: <reduces "<finding>" now | could reduce "<finding>">, <how>

**Unverified**

- <blocked check, and the input that would complete it>
- <input the user supplied, and the date>
```

Leave out a findings, configuration or unverified list that would be empty.

An entry without a **Hashes** line hasn't been reviewed by this skill. Its
findings came from an earlier review and are leads, not conclusions.

Entries move to **Rejected** or **Removed** only when the user says so. Keep
their findings there, with a line giving the reason and the date.
