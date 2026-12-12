#!/usr/bin/env node
/** Entry point for `brain-admin`; see admin-cli.ts for the commands. */
import { runAdmin } from './admin-cli.js';

const code = await runAdmin(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exitCode = code;
