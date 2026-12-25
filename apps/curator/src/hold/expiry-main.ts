#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runHoldExpiryWorker } from './expiry-worker.js';

export async function holdExpiryMain(args: readonly string[]): Promise<number> {
  if (
    (args.length !== 2 && args.length !== 3) ||
    args[0] !== '--config' ||
    !args[1] ||
    (args.length === 3 && args[2] !== '--apply')
  ) {
    process.stderr.write(
      'Usage: curator-hold-expiry --config /absolute/private/worker.json [--apply]\nDefault: preview only; no sender or receipt writes.\n',
    );
    return 2;
  }
  const result = await runHoldExpiryWorker(args[1], args[2] === '--apply');
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.refusalReason === 'approval_expired')
    process.stderr.write(
      `Approval expired at ${result.approvalExpiresAt}. No hold-expiry warning is being sent. Renew expiresAt in this configuration and in the notification adapter's.\n`,
    );
  else if (result.approvalExpiresSoon)
    process.stderr.write(
      `Approval ends at ${result.approvalExpiresAt}. Hold-expiry warnings stop then unless it is renewed.\n`,
    );
  if (!result.ok) return 1;
  if (result.reconciliationRequired.length) return 3;
  return result.approvalExpiresSoon ? 4 : 0;
}
function direct(): boolean {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}
if (direct()) process.exitCode = await holdExpiryMain(process.argv.slice(2));
