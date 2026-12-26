# Users, sign-in and security

## Invite someone to HomeCloud
Nobody can sign up by themselves. An Admin opens **Users & access → Invite user** in HomeCloud (AWS: IAM users), types a
username, picks a role, and chooses how long the link works: 1, 3 or 7 days. The link is shown only once and works once.
Send it over a private channel.

The person opens the link, chooses a password, signs in, and scans a QR code with an authenticator app. They also need
to reach your laptop: share it with them in Tailscale (Machine → Share).

Usernames have 3 to 32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter. They can't
be changed later. Open invites can be revoked on the same page. An old link says "This invite link is used, expired or
revoked. Ask the admin for a new one."

## Roles: what can Admin and Read-only users do
HomeCloud has two roles:

- **Admin** (AWS: AdministratorAccess): everything, including users, backups and the real AWS account.
- **Read-only** (AWS: ReadOnlyAccess without data): sees every page, status, metric, log and the audit log, can ask the
  Assistant, run a reachability check, and check a template. Cannot change anything.

Read-only users can't see secret values, decrypt SecureString parameters, open or download files in buckets, or see share
links, API keys and the list of users. When they try to change something they get "Your role is Read-only: you can look at
everything but not change it. Ask an admin."

An Admin changes a role on **Users & access**. You can't take away your own admin rights, and the last admin can't be
removed.

## Remove someone's access
On HomeCloud's **Users & access** page an Admin has three buttons:

- **Sign out:** ends all their sessions now. They can sign in again.
- **Disable:** signs them out at once and blocks sign-in. Their API keys stop working too. **Enable** gives access back.
- **Delete:** removes the user, their sessions and their API keys for good. What they made (instances, buckets and so on)
  stays, and the audit log keeps their actions.

Share links they made keep working until they expire: revoke those on the bucket's **Share links** tab. Everything done on
this page is in the audit log.

## Sign-in, two-factor codes and sessions
Every HomeCloud sign-in needs a password and a 6-digit code from an authenticator app (2FA). You set the app up at your
first sign-in.

- You are signed out after **30 minutes** without activity, and after **12 hours** in any case.
- 5 wrong passwords from one address: "Too many attempts. Wait 15 minutes."
- 5 wrong codes lock 2FA for 15 minutes. Each further lock lasts twice as long, up to 24 hours, and the owner's phone gets
  an alert, because someone may know the password. A right code clears this.
- A code works only once.

**Settings → Your devices** lists each browser you use, for example "Chrome on Windows". You can rename a device, sign out
one, sign out everywhere else, or remove a signed-out one from the list. A browser keeps one row however often you sign in; a private window or cleared cookies
count as a new device. Devices not used for 30 days drop off the list.

## Change my password
In HomeCloud open **Settings → Change password**. The new password needs at least 12 characters, can't contain your
username, and must be different from the current one. A short sentence works well. All your other devices are signed out.

If you forgot the password, the owner of the laptop can set a new one in WSL. The command asks for it:

```bash
docker exec -it hc-api node src/cli.ts reset-password --username <name>
```

## I lost my phone or my authenticator app
HomeCloud can't show the old QR code again. Reset two-factor sign-in on the laptop, in WSL:

```bash
docker exec -it hc-api node src/cli.ts reset-totp --username <name>
```

You are signed out everywhere. At the next sign-in, type your password and scan a new QR code with the new app. If "That
code is not right. Check the time on your phone." keeps coming, the phone's clock is probably wrong: turn on automatic
time.

## Is HomeCloud safe? How it is protected
- **No open ports:** HomeCloud listens only on the laptop itself (`127.0.0.1`). Other devices come in through Tailscale.
- **Sign-in:** password plus 2FA, with limits on wrong tries.
- **Encryption:** secrets, SecureString parameters and API keys are encrypted with KMS before they are stored. Backups are
  encrypted on the laptop before they go to AWS.
- **Isolation:** VPCs can't reach each other. Instances run without extra rights and with fixed CPU and RAM limits.
- **AWS:** a limited IAM user, used only if it belongs to your own account, plus a budget alert.
- **Audit log:** every sign-in and change is recorded.

Limit to know: the KMS keys are stored on the laptop's disk, so keep Windows device encryption (BitLocker) on.

## See who changed something: the audit log
The HomeCloud **Audit log** page (AWS: CloudTrail) lists every sign-in and every change: when, who, what action, on which
resource, from which device, and whether it worked. Search by user, action, resource or detail, for example `web-1`,
`DeleteSubnet` or a username, and filter on OK or Failed.

HomeCloud's own automatic actions are there too, with names such as `reconciler` (restarted or replaced a container),
`autoscaling`, `alarms`, `backup` and `ops`. The latest entries are also on the **Overview** page, and each instance and
service shows its own on its **Events** tab.
