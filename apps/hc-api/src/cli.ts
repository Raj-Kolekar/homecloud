// Admin commands, run inside the hc-api container:
//   docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username admin
//   docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts reset-totp --username admin
//   ... list-users | delete-user --username <name> | reset-password --username <name>
// The password is typed interactively (never on the command line, so it stays out of shell history).
import { createInterface } from 'node:readline';
import { openDb } from './db.ts';
import { hashPassword, passwordProblem } from './auth/crypto.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    let muted = false;
    out._writeToOutput = (s: string) => { if (!muted) out.output.write(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    muted = true;
  });
}

const db = openDb(process.env.DATA_DIR ?? './data');
const cmd = process.argv[2];
const username = arg('username') ?? 'admin';

if (cmd === 'create-admin') {
  if (!/^[a-z][a-z0-9._-]{2,31}$/.test(username)) throw new Error('username: 3-32 chars, lowercase letters, digits, . _ -');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    console.error(`User ${username} already exists. Use reset-password.`);
    process.exit(1);
  }
  const pw = await askHidden('New password (12+ chars): ');
  const problem = passwordProblem(pw);
  if (problem) { console.error(problem); process.exit(1); }
  if ((await askHidden('Repeat password: ')) !== pw) { console.error('Passwords do not match.'); process.exit(1); }
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run(username, hashPassword(pw), Date.now());
  console.log(`Created ${username}. Sign in to the Console; it will ask you to set up an authenticator app.`);
} else if (cmd === 'reset-password') {
  const pw = await askHidden('New password (12+ chars): ');
  const problem = passwordProblem(pw);
  if (problem) { console.error(problem); process.exit(1); }
  const r = db.prepare('UPDATE users SET pass_hash = ? WHERE username = ?').run(hashPassword(pw), username);
  db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(username);
  console.log(r.changes ? `Password changed for ${username}; all sessions signed out.` : `No user ${username}.`);
} else if (cmd === 'reset-totp') {
  const r = db.prepare('UPDATE users SET totp_secret = NULL, totp_enrolled = 0 WHERE username = ?').run(username);
  db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE username = ?)').run(username);
  console.log(r.changes ? `TOTP reset for ${username}; next sign-in sets up a new authenticator.` : `No user ${username}.`);
} else if (cmd === 'delete-user') {
  const r = db.prepare('DELETE FROM users WHERE username = ?').run(username);
  console.log(r.changes ? `Deleted ${username} and their sessions.` : `No user ${username}.`);
} else if (cmd === 'list-users') {
  for (const u of db.prepare('SELECT username, totp_enrolled, created_at FROM users').all() as { username: string; totp_enrolled: number; created_at: number }[]) {
    console.log(`${u.username}	2FA ${u.totp_enrolled ? 'on' : 'not set up'}	created ${new Date(u.created_at).toISOString()}`);
  }
} else {
  console.log('Usage: node src/cli.ts <create-admin|reset-password|reset-totp|delete-user|list-users> [--username admin]');
  process.exit(cmd ? 1 : 0);
}
db.close();
