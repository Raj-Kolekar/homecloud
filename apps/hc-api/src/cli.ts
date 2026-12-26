// Admin commands, run inside the hc-api container:
//   docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username admin
//   docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts reset-totp --username admin
//   ... list-users | delete-user --username <name> | reset-password --username <name>
//   ... backup-list | backup-restore --run <id>   (restores into /data/restore/<id>/, never over live data)
//   ... assistant-eval [--answers]   (retrieval + off-topic gate on the evaluation set; --answers also asks the model)
//   ... logs-decrypt --in <day>.jsonl.gz.enc [--out file]   (an archived log day, after restoring it in S3)
//   ... ops-status | ops-sweep [--wait] | ops-check | ops-record | ops-update | ops-claim | ops-report | ops-clear
//       (12-hourly health sweep + fix log; see src/ops/cli.ts and docs/runbooks/health-sweep.md)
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

if (cmd?.startsWith('ops-')) {
  const { opsCli, OPS_COMMANDS } = await import('./ops/cli.ts');
  if (!OPS_COMMANDS.includes(cmd)) { console.error(`Unknown: ${cmd}. One of ${OPS_COMMANDS.join(', ')}`); process.exit(1); }
  const code = await opsCli(db, cmd, arg, (n) => process.argv.includes(`--${n}`), process.env.HC_TZ || 'Asia/Kolkata');
  db.close();
  process.exit(code);
} else if (cmd === 'create-admin') {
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
  // Like the Console does: a later user with the same name must not inherit the old one's API keys or open invites.
  const keys = r.changes ? Number(db.prepare('DELETE FROM api_keys WHERE owner = ?').run(username).changes) : 0;
  if (r.changes) db.prepare('DELETE FROM invites WHERE created_by = ? AND used_at IS NULL').run(username);
  console.log(r.changes ? `Deleted ${username}, their sessions${keys ? `, ${keys} API key(s)` : ''} and open invites.` : `No user ${username}.`);
} else if (cmd === 'list-users') {
  for (const u of db.prepare('SELECT username, totp_enrolled, created_at FROM users').all() as { username: string; totp_enrolled: number; created_at: number }[]) {
    console.log(`${u.username}	2FA ${u.totp_enrolled ? 'on' : 'not set up'}	created ${new Date(u.created_at).toISOString()}`);
  }
} else if (cmd === 'snapshot-db') {
  // hc-updater runs this before switching versions. A consistent copy; the last 5 are kept.
  const { mkdirSync, readdirSync, rmSync, statSync } = await import('node:fs');
  const dir = `${process.env.DATA_DIR ?? './data'}/pre-update`;
  const name = (arg('name') ?? `manual-${Date.now()}`).replace(/[^\w.-]/g, '');
  mkdirSync(dir, { recursive: true });
  db.exec(`VACUUM INTO '${dir}/${name}.db'`);
  const old = readdirSync(dir).filter((f) => f.endsWith('.db')).sort((a, b) => statSync(`${dir}/${b}`).mtimeMs - statSync(`${dir}/${a}`).mtimeMs).slice(5);
  for (const f of old) rmSync(`${dir}/${f}`, { force: true });
  console.log(`${dir}/${name}.db`);
} else if (cmd === 'logs-decrypt') {
  // An archived log day (homecloud/logs/…, Deep Archive): restore it in S3 first, download it, then decrypt here.
  const { Decrypt, deriveKey, keyMatches } = await import('./backup/crypto.ts');
  const { getSetting } = await import('./db.ts');
  const { createReadStream, createWriteStream } = await import('node:fs');
  const { pipeline } = await import('node:stream/promises');
  const inFile = arg('in');
  if (!inFile) { console.error('Usage: logs-decrypt --in 2026-12-11.jsonl.gz.enc [--out 2026-12-11.jsonl.gz]'); process.exit(1); }
  const outFile = arg('out') ?? inFile.replace(/\.enc$/, '');
  const rec = getSetting<{ kdf: Parameters<typeof deriveKey>[1]; check: string } | null>(db, 'backupKey', null);
  if (!rec) { console.error('No backup key on this host (Backups → passphrase). Run this where the archive was made.'); process.exit(1); }
  const key = await deriveKey(await askHidden('Backup passphrase: '), rec.kdf);
  if (!keyMatches(key, rec.check)) { console.error('That is not the backup passphrase (archives made before a passphrase change need the old one).'); process.exit(1); }
  await pipeline(createReadStream(inFile), new Decrypt(key), createWriteStream(outFile));
  console.log(`Wrote ${outFile}: gzip'd newline JSON (zcat ${outFile} | head).`);
} else if (cmd === 'backup-list' || cmd === 'backup-restore') {
  // Works on a fresh laptop too: needs only the homecloud AWS key (secrets/aws.env) and the backup passphrase.
  const { SdkAws } = await import('./aws/client.ts');
  const { listRunIds, readRunJson, restoreTo, ROOT } = await import('./backup/engine.ts');
  const expected = process.env.HC_AWS_ACCOUNT_ID ?? '';
  if (!process.env.AWS_ACCESS_KEY_ID || !/^\d{12}$/.test(expected)) { console.error('Needs secrets/aws.env (scripts/aws-credentials.sh) with HC_AWS_ACCOUNT_ID.'); process.exit(1); }
  const api = new SdkAws(process.env.AWS_REGION || 'ap-south-1');
  const me = await api.whoami();
  if (me.account !== expected) { console.error(`The key belongs to ${me.account}, not ${expected}. Refusing.`); process.exit(1); }
  const bucket = arg('bucket') ?? (await api.stacks()).find((x) => x.name === 'hc-backup')?.outputs.BucketName;
  if (!bucket) { console.error('No hc-backup stack found; pass --bucket hc-backup-<suffix>.'); process.exit(1); }
  const t = { api, bucket };
  if (cmd === 'backup-list') {
    for (const id of (await listRunIds(t)).reverse()) {
      const r = await readRunJson(t, id);
      if (r) console.log(`${id}\t${new Date(r.startedAt).toISOString()}\t${Math.round(r.bytes / 1024)} KB\t${r.items.map((i) => i.name).join(', ')}`);
    }
  } else {
    const run = arg('run');
    if (!run || !/^[\w.:-]{1,80}$/.test(run)) { console.error('Pass --run <id> (see backup-list).'); process.exit(1); }
    const out = `${process.env.DATA_DIR ?? './data'}/restore/${run}`;
    const pass = await askHidden('Backup passphrase: ');
    console.log(`Restoring s3://${bucket}/${ROOT}/runs/${run} into ${out} (live data is not touched):`);
    try { await restoreTo(t, pass, run, out, (l) => console.log(l)); }
    catch (e) { console.error(`Restore failed: ${(e as Error).message}`); process.exit(1); }
    const r = `/data/restore/${run}`;
    console.log(`
Done. To put it in place (on the laptop, in WSL, from ~/homecloud), stop what uses the data first:
  docker compose -f stacks/console.yml stop hc-api hc-kms
  # database (keeps the current one as hc.db.before-restore)
  docker run --rm -v hc-api-data:/data ${'busybox:1.37'} sh -c 'cp /data/hc.db /data/hc.db.before-restore && cp ${r}/hc.db /data/hc.db && rm -f /data/hc.db-wal /data/hc.db-shm'
  # KMS keys (the current ones are kept in hc-api-data:/data/kms.before-restore)
  docker run --rm -v hc-kms-data:/k -v hc-api-data:/data busybox:1.37 sh -c 'mkdir -p /data/kms.before-restore && cp -a /k/. /data/kms.before-restore/ && rm -rf /k/* && tar -xf ${r}/kms-data.tar -C /k --strip-components=1'
  # each volume: docker run --rm -v hc-<vol-id>:/v -v hc-api-data:/data busybox:1.37 sh -c 'tar -xf ${r}/volumes/<vol-id>.tar -C /v --strip-components=1'
  # buckets: the files are in ${r}/buckets/<bucket>/ (upload them in the Console or with the aws CLI)
  docker compose -f stacks/console.yml up -d
Then delete ${r} when you're happy.`);
  }
} else if (cmd === 'assistant-eval') {
  // ADR-0010: how well the Assistant finds the right docs, and where the off-topic cut-off should be.
  const { loadConfig } = await import('./config.ts');
  const { Knowledge } = await import('./assistant/knowledge.ts');
  const { Ollama } = await import('./assistant/ollama.ts');
  const { GATE, SYSTEM } = await import('./assistant/routes.ts');
  const ai = loadConfig().ai;
  if (!ai) throw new Error('AI_URL is not set: the Assistant is off on this host.');
  const ollama = new Ollama(ai.url);
  const k = new Knowledge(db, ollama, ai.embedModel, ai.knowledgeDir);
  if (!k.size.chunks) throw new Error('The docs are not indexed yet (Console → Assistant → Set up).');
  const gate = ai.gate ?? GATE;
  const set = JSON.parse((await import('node:fs')).readFileSync(new URL('./assistant/eval-questions.json', import.meta.url), 'utf8')) as { questions: { q: string; source?: string | string[]; facts?: string[]; live?: boolean; offTopic?: boolean }[]; templates?: { says: string[]; roles: string[]; copies?: number; buckets?: number; queues?: number; alerts?: boolean; has?: string }[] };
  const answers = process.argv.includes('--answers');
  const on: number[] = [], off: number[] = [];
  let hits = 0, withSource = 0, factsOk = 0, asked = 0;
  console.log(`Evaluating ${set.questions.length} questions · ${k.size.chunks} passages · gate ${gate}${answers ? ` · answers by ${ai.chatModel}` : ''}\n`);
  for (const x of set.questions) {
    const found = await k.search(x.q, 5);
    const best = found[0]?.score ?? 0;
    (x.offTopic ? off : x.live ? [] : on).push(best);
    const want = x.source ? (Array.isArray(x.source) ? x.source : [x.source]) : [];
    const hit = !want.length || found.some((f) => want.some((w) => f.source.startsWith(w)));
    if (want.length) { withSource++; if (hit) hits++; }
    const pass = best >= gate;
    const ok = x.offTopic ? !pass : x.live ? true : pass && hit;
    let note = '';
    if (answers && !x.offTopic && !x.live && x.facts?.length) {
      asked++;
      const context = found.filter((f) => f.score >= 0.4).map((f) => `### ${f.heading} (${f.source})\n${f.text}`).join('\n\n');
      let text = '';
      for await (const c of ollama.chat({ model: ai.chatModel, messages: [{ role: 'system', content: `${SYSTEM}\n\nContext:\n${context}` }, { role: 'user', content: x.q }], maxTokens: 400, signal: AbortSignal.timeout(120_000) })) text += c.message?.content ?? '';
      const missing = x.facts.filter((f) => !text.toLowerCase().includes(f.toLowerCase()));
      if (!missing.length) factsOk++;
      note = missing.length ? ` · answer missing: ${missing.join(', ')}` : ' · answer has the facts';
    }
    console.log(`${ok ? 'ok  ' : 'MISS'} ${best.toFixed(3)} ${(found[0]?.source ?? '-').padEnd(26).slice(0, 26)} ${x.offTopic ? '(general)' : x.live ? '(live: tools)' : ''} ${x.q}${note}`);
  }
  if (answers && set.templates?.length) {
    const { FORM_PROMPT, FORM_SCHEMA, buildTemplate, formRequest, readForm, templateRequests } = await import('./assistant/stackwriter.ts');
    const { checkTemplate } = await import('./stacks/template.ts');
    let good = 0;
    console.log('\nTemplates');
    for (const t of set.templates) {
      const reqs = templateRequests(t.says.flatMap((content, i) => [...(i ? [{ role: 'assistant', content: 'ok' }] : []), { role: 'user', content }]));
      const wrong: string[] = [];
      if (!reqs) wrong.push('not seen as a template request');
      else {
        const r = await ollama.form({ model: ai.chatModel, schema: FORM_SCHEMA, maxTokens: 600, signal: AbortSignal.timeout(120_000), messages: [{ role: 'system', content: FORM_PROMPT }, { role: 'user', content: formRequest(reqs) }] });
        const f = readForm(r.json, reqs), b = buildTemplate(f, { said: reqs.join('\n') }), c = checkTemplate(b.yaml);
        const roles = f.apps.map((a) => (a.role === 'mysql' ? 'postgres' : a.role === 'demo-app' ? 'website' : a.role)).sort();
        if (!c.ok) wrong.push(c.errors[0]!);
        if (roles.join() !== [...t.roles].sort().join()) wrong.push(`runs ${roles.join(', ') || 'nothing'}, wanted ${t.roles.join(', ') || 'nothing'}`);
        if (t.copies && !f.apps.some((a) => a.copies === t.copies)) wrong.push(`no app with ${t.copies} copies`);
        if (t.buckets !== undefined && f.buckets.length !== t.buckets) wrong.push(`${f.buckets.length} buckets`);
        if (t.queues !== undefined && f.queues.length !== t.queues) wrong.push(`${f.queues.length} queues`);
        if (t.alerts && !f.alerts) wrong.push('no alarms');
        if (t.has && !b.yaml.includes(t.has)) wrong.push(`missing ${t.has}`);
      }
      if (!wrong.length) good++;
      console.log(`${wrong.length ? 'MISS' : 'ok  '} ${t.says.join(' → ').replace(/\s+/g, ' ').slice(0, 110)}${wrong.length ? ` · ${wrong.join('; ')}` : ''}`);
    }
    console.log(`Templates right: ${good}/${set.templates.length}`);
  }
  const lowOn = Math.min(...on), highOff = Math.max(...off);
  console.log(`\nRetrieval: right doc in the top 5 for ${hits}/${withSource}`);
  console.log(`Gate ${gate}: lets through ${on.filter((v) => v >= gate).length}/${on.length} on-topic, sends ${off.filter((v) => v < gate).length}/${off.length} general questions to the general mode`);
  console.log(`Weakest on-topic match ${lowOn.toFixed(3)}, strongest off-topic ${highOff.toFixed(3)} → ${lowOn > highOff ? `a cut-off of ${((lowOn + highOff) / 2).toFixed(2)} separates them (set AI_GATE)` : 'they overlap: keep the gate below the weakest on-topic one and rely on the system prompt for the rest'}`);
  if (answers) console.log(`Answers with all expected facts: ${factsOk}/${asked}`);
} else {
  console.log('Usage: node src/cli.ts <create-admin|reset-password|reset-totp|delete-user|list-users|backup-list|backup-restore|snapshot-db|logs-decrypt|assistant-eval|ops-status|ops-sweep|…> [--username admin] [--run <id>] [--answers]');
  process.exit(cmd ? 1 : 0);
}
db.close();
