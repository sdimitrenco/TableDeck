# TableDeck

[![CI](https://github.com/sdimitrenco/TableDeck/actions/workflows/ci.yml/badge.svg)](https://github.com/sdimitrenco/TableDeck/actions/workflows/ci.yml)

A database client for PostgreSQL, MySQL and MariaDB inside VS Code: browse the schema, run SQL and edit rows in a grid.

> TableDeck is a preview. Mark production connections as read-only until you trust it with your data.

![Editing rows in the data grid](docs/grid.png)

## Features

- **Explorer.** Databases, schemas, tables, views, routines, columns, indexes and foreign keys. Hover over `tables` and click the funnel to filter by name as you type.
- **Data grid.** Edit cells, add and delete rows, then submit everything in one transaction. Preview the SQL first. If any statement fails, nothing is saved and your edits stay in the grid.
- **SQL console.** Runs the statement at the caret. Autocomplete knows tables, columns, aliases and foreign keys in `JOIN ... ON`.
- **Transactions.** Switch a console between automatic and manual commit from the status bar.
- **Related rows.** Follow foreign keys in both directions.
- **Copy and export.** CSV, TSV, JSON, SQL inserts and Markdown.
- **Safety.** Read-only connections, and a confirmation before `DROP`, `TRUNCATE`, and `UPDATE` or `DELETE` without `WHERE`.

![SQL console with results](docs/console.png)

## Getting started

1. Open **TableDeck** in the activity bar and click **Add Data Source**.
2. Expand the connection, then double-click a table to edit its data.
3. Click the terminal icon next to a database or schema to open a console.

Coming from PhpStorm or another JetBrains IDE? **Import from PhpStorm** reads the connections stored in your project's `.idea` folder. Passwords are not stored there, so you enter them once. Connections that use an SSH tunnel are skipped.

Passwords are saved only if you choose to, in VS Code's secret storage.

## Shortcuts

On macOS, use Cmd instead of Ctrl.

| Where | Keys | Action |
| --- | --- | --- |
| Console | Ctrl+Enter | Run the selection or the statement at the caret |
| Anywhere | Ctrl+Alt+Shift+N | Go to table or view |
| Grid | Enter, F2 or typing | Edit the cell |
| Grid | Alt+Insert, Ctrl+Y | Add a row, delete the selected rows |
| Grid | Ctrl+Alt+N, Ctrl+Alt+Z | Set NULL, revert the selected cells |
| Grid | Ctrl+Enter | Submit pending changes |
| Grid | Ctrl+B or Ctrl+click | Open the row a foreign key points to |
| Grid | Ctrl+C, Ctrl+V | Copy in the chosen format, paste TSV |
| Grid | Ctrl+F, F5 | Find in page, reload |

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `tabledeck.pageSize` | 500 | Rows per page in the data grid |
| `tabledeck.resultLimit` | 500 | Maximum rows fetched per console result |
| `tabledeck.confirmUnsafeStatements` | true | Confirm destructive statements |

## Not supported yet

SSH tunnels, editing console results, CSV import, schema diagrams and comparison, a visual table designer, and other database engines.

## Development

    npm install
    npm run package

`npm test` runs the unit tests. The driver tests create and drop tables, so point them only at disposable servers whose password is `secret`. MySQL also needs a database called `app`:

    TEST_PG_PORT=55432 TEST_MYSQL_PORT=53306 npm test

To release, bump the version in `package.json` and `package-lock.json` with `npm version --no-git-tag-version`, add a section to `CHANGELOG.md`, commit, then push a matching tag such as `v0.3.0`. GitHub Actions tests and builds it, creates the GitHub release, then waits for approval before publishing to the Marketplace.

## License

[MIT](LICENSE). Bundled packages are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
