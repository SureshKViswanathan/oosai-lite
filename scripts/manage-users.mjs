#!/usr/bin/env node
/**
 * Hospital IT User Management CLI for OOSAI-Lite
 * Commands:
 *   list [--json]
 *   bootstrap-admin [--username admin] --password <pwd> [--password-env VAR] [--name "Hospital IT Admin"]
 *   add --username <u> --password <p> [--password-env VAR] --name <doctorName> [--doctor-id <n>] [--department <d>] [--role DOCTOR|ADMIN]
 *   bulk-import <file.json> [--update-existing]
 *   reset-password --username <u> --password <p> [--password-env VAR]
 *   disable --username <u> [--force]
 *   enable --username <u>
 *   delete --username <u> [--force]
 * Global options:
 *   --db <sqlite-path>  (defaults to OOSAI_DB_PATH or backend/data/oosai-lite.sqlite)
 */

import fs from 'node:fs';
import { loadConfig } from '../backend/src/config.js';
import { openDatabase } from '../backend/src/db.js';
import {
  listUsers,
  createUser,
  bulkImportUsers,
  resetUserPassword,
  setUserActive,
  forceLogoutUser,
  deleteUser,
} from '../backend/src/users.js';
import { listActiveLockouts, unlockRateLimit } from '../backend/src/rateLimiter.js';

function printUsage() {
  console.log(`OOSAI-Lite User Management CLI

Usage:
  node scripts/manage-users.mjs <command> [options]

Commands:
  list [--json]
  bootstrap-admin [--username admin] (--password <pwd> | --password-env <VAR> | --password-stdin) [--name <displayName>]
  add --username <u> (--password <pwd> | --password-env <VAR> | --password-stdin) --name <doctorName> [--doctor-id <n>] [--department <dept>] [--role DOCTOR|ADMIN]
  bulk-import <file.json> [--update-existing]
  reset-password --username <u> (--password <pwd> | --password-env <VAR> | --password-stdin)
  disable --username <u> [--force]
  enable --username <u>
  unlock (--username <u> | --ip <ip> | --all)
  lockouts [--json]
  logout-all --username <u>
  delete --username <u> [--force]

Global options:
  --db <path>   Path to SQLite database (defaults to OOSAI_DB_PATH or backend/data/oosai-lite.sqlite)

Password policy:
  Min 12 chars, max 128 chars, uppercase + lowercase + digit + special char, no spaces,
  must not contain username, must not be a known demo password.`);
}

const BOOLEAN_FLAGS = new Set(['json', 'force', 'update-existing', 'all', 'password-stdin', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || '', args: positional.slice(1), flags };
}

function resolvePassword(flags) {
  if (flags['password-stdin']) {
    const raw = fs.readFileSync(0, 'utf8');
    const firstLine = raw.split(/\r?\n/)[0] || '';
    if (!firstLine) {
      throw new Error('No password provided on stdin (--password-stdin)');
    }
    return firstLine;
  }
  if (typeof flags['password-env'] === 'string') {
    const val = process.env[flags['password-env']];
    if (!val) {
      throw new Error(`Environment variable "${flags['password-env']}" is not set or empty`);
    }
    return val;
  }
  if (typeof flags.password === 'string') {
    return flags.password;
  }
  return '';
}

function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || flags.help) {
    printUsage();
    process.exit(command ? 0 : 1);
  }

  const config = loadConfig(flags.db ? { dbPath: flags.db } : {});
  const db = openDatabase(config.dbPath, { seedDemoUsers: false, seedCatalogs: false });

  try {
    switch (command) {
      case 'list': {
        const users = listUsers(db);
        if (flags.json) {
          console.log(JSON.stringify(users, null, 2));
        } else if (users.length === 0) {
          console.log('No users found.');
        } else {
          console.table(
            users.map((u) => ({
              id: u.id,
              username: u.username,
              role: u.role,
              active: u.active ? 'ACTIVE' : 'DISABLED',
              doctorId: u.doctorId ?? '-',
              doctorName: u.doctorName,
              department: u.department ?? '-',
            }))
          );
        }
        return;
      }

      case 'bootstrap-admin': {
        const username = typeof flags.username === 'string' ? flags.username : 'admin';
        const password = resolvePassword(flags);
        const doctorName = typeof flags.name === 'string' ? flags.name : 'Hospital IT Administrator';
        const res = createUser(
          db,
          { username, password, doctorId: 1, doctorName, department: 'Hospital IT', role: 'ADMIN' },
          { actor: 'cli:bootstrap-admin' }
        );
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(`Bootstrapped ADMIN user "${res.user.username}" (id=${res.user.id}).`);
        return;
      }

      case 'add': {
        const password = resolvePassword(flags);
        const res = createUser(
          db,
          {
            username: flags.username,
            password,
            doctorId: flags['doctor-id'] ?? flags.doctorId,
            doctorName: flags.name ?? flags['doctor-name'] ?? flags.doctorName,
            department: flags.department,
            role: flags.role || 'DOCTOR',
          },
          { actor: 'cli:add' }
        );
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(`Created ${res.user.role} user "${res.user.username}" (id=${res.user.id}).`);
        return;
      }

      case 'bulk-import': {
        const filePath = args[0] || flags.file;
        if (!filePath || typeof filePath !== 'string') {
          console.error('Error: bulk-import requires a JSON file path');
          process.exit(1);
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          console.error(`Error: failed to parse JSON file "${filePath}": ${err.message}`);
          process.exit(1);
        }
        const usersArray = Array.isArray(parsed) ? parsed : parsed?.users;
        const res = bulkImportUsers(db, usersArray, {
          updateExisting: Boolean(flags['update-existing']),
          actor: 'cli:bulk-import',
        });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          if (res.errors) console.error(JSON.stringify(res.errors, null, 2));
          process.exit(1);
        }
        console.log(
          `Bulk import complete: created=${res.created}, updated=${res.updated}, skipped=${res.skipped}`
        );
        return;
      }

      case 'reset-password': {
        const password = resolvePassword(flags);
        const res = resetUserPassword(db, flags.username, password, { actor: 'cli:reset-password' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(
          `Password reset for "${res.username}" (revoked ${res.revokedRefreshTokens} active refresh token(s)).`
        );
        return;
      }

      case 'disable': {
        const res = setUserActive(db, flags.username, false, {
          actor: 'cli:disable',
          force: Boolean(flags.force),
        });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(
          `Disabled user "${res.username}" (revoked ${res.revokedRefreshTokens} active refresh token(s)).`
        );
        return;
      }

      case 'enable': {
        const res = setUserActive(db, flags.username, true, { actor: 'cli:enable' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(`Enabled user "${res.username}".`);
        return;
      }

      case 'unlock': {
        const res = unlockRateLimit(
          db,
          {
            username: typeof flags.username === 'string' ? flags.username : undefined,
            ip: typeof flags.ip === 'string' ? flags.ip : undefined,
            all: Boolean(flags.all),
          },
          { actor: 'cli:unlock' }
        );
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(
          `Unlocked ${res.scope} target "${res.target}" (cleared ${res.clearedBuckets} lockout bucket(s)).`
        );
        return;
      }

      case 'lockouts': {
        const lockouts = listActiveLockouts(db);
        if (flags.json) {
          console.log(JSON.stringify(lockouts, null, 2));
        } else if (lockouts.length === 0) {
          console.log('No active login lockouts.');
        } else {
          console.table(
            lockouts.map((l) => ({
              scope: l.scope,
              subject: l.subject,
              retryAfterSec: l.retryAfterSec,
              lockedUntil: l.lockedUntil,
            }))
          );
        }
        return;
      }

      case 'logout-all': {
        const res = forceLogoutUser(db, flags.username, { actor: 'cli:logout-all' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(
          `Logged out all sessions for "${res.username}" (invalidated access tokens & revoked ${res.revokedRefreshTokens} active refresh token(s)).`
        );
        return;
      }

      case 'delete': {
        const res = deleteUser(db, flags.username, {
          actor: 'cli:delete',
          force: Boolean(flags.force),
        });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        console.log(`Deleted user "${res.username}" (cleaned ${res.deletedDevices} enrolled device(s)).`);
        return;
      }

      default:
        console.error(`Unknown command: "${command}"`);
        printUsage();
        process.exit(1);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`Fatal error: ${err?.message || err}`);
  process.exit(1);
}
