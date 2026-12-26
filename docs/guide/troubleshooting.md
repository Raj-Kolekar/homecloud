# Troubleshooting HomeCloud: common errors and what to do

## "'aws' is not recognized as an internal or external command"
The AWS CLI isn't installed on Windows yet. HomeCloud doesn't install it. Install it once in PowerShell:

```powershell
winget install -e --id Amazon.AWSCLI
```

Then **close the terminal and open a new one**: an open terminal doesn't see new programs. Check it with `aws --version`
(not `aws -v`), and run the lines from the bucket's **Access keys** tab again. They work in PowerShell and in Command Prompt;
WSL isn't needed. If the secret is gone, delete the key in that tab and create a new one: HomeCloud shows it only once.

## "Unable to locate credentials" or "Unknown access key" with aws ssm
For HomeCloud parameters and secrets, the aws CLI needs an API key saved in a profile, and `--profile` in every command.

- **Unable to locate credentials:** `--profile` is missing, so aws found no key. Don't run `aws login`: that signs in to real
  AWS, not HomeCloud. Undo it with `aws logout`.
- **Unknown access key ASIA… or AKIA…:** the command used a real AWS key. Add `--profile homecloud-api`.
- **Unknown access key GK…:** that's a bucket's access key, only for `aws s3`. Use an API key (`HCAK…`) from **Settings → API
  keys**.
- **Parameter … does not exist:** check the name on the **Parameter Store** page.
- **The value is a long unreadable text:** it's a SecureString, still encrypted. Add `--with-decryption`. HomeCloud has no
  separate KMS permissions: a key with the `read` or `ssm` scope may decrypt.

The command line guide shows how to save the key as the profile `homecloud-api`.

## "'hc' is not recognized": how to run the hc command
HomeCloud's `hc` command line is part of the HomeCloud folder and isn't installed for Windows yet. Open a terminal in that
folder and run `npm install -g ./apps/hc-cli` once; then open a new terminal, and `hc stack list` works anywhere. Without
installing it, `npx hc stack list` works inside that folder. It needs Node 26. It uses an API key from **Settings → API
keys**, not a bucket's access key, and it has no `--profile` option.

## "Not enough memory" or "Not enough CPU" when I launch something
HomeCloud refuses a launch, scale or deploy that doesn't fit the workload limit: "Not enough memory: this needs 512 MB, but
only 256 MB of your 2.5 GB workload limit is free. Stop or remove something, pick a smaller size, or raise the workload
limit on the Hardware page."

- Stop or terminate instances you don't use, or scale services down. Stopped instances don't count.
- Pick a smaller size, such as `t.nano` (128 MB) or `t.micro` (256 MB).
- Raise **Workload limits** on the **Hardware** page. If that says "That leaves under 0.6 GB for HomeCloud itself", the WSL2
  virtual machine (4.5 GB) is the limit.

## My instance is failed or keeps restarting
In HomeCloud an instance that stops 5 times in 5 minutes becomes **failed**: "Keeps stopping (exit code 1, 5 restarts in 5
minutes). Check its logs, then press Start to try again."

1. Open the instance's **Logs** tab and read the last lines.
2. Exit code **137**: usually out of memory. Terminate it and launch it with a bigger size.
3. Exit code **0**: the program finished. An instance needs a program that keeps running.
4. PostgreSQL that stops at once: check that `POSTGRES_PASSWORD` is set, and with a volume also
   `PGDATA=/var/lib/postgresql/data/pgdata`.
5. Press **Start** to try again.

## My service is failed or its copies are unhealthy
HomeCloud replaces a service copy that stops, or that fails its health check for 30 seconds. After 10 replacements in 5
minutes the service becomes **failed**: "Copies keep failing (10 replacements in 5 minutes). Check a copy's logs, then press
Retry."

- **Logs** tab: does the app start, or stop with an error?
- **Health check path:** the app must answer it with a success code over HTTP. The default is `/`. If your app only answers
  on another path, the service must be created with that path.
- **Port:** the app must listen on the port of the image, on all addresses (`0.0.0.0`), not only on localhost.
- After a bad update, use **Deploy & roll back → Roll back**.

Then press **Retry**.

## "Couldn't download image"
HomeCloud downloads an image at its first use. If that fails, the instance or service is **failed** with "Couldn't download
image name:tag: …".

- Check the name and tag. It must exist in the registry, for example `httpd:2.4-alpine` on Docker Hub.
- Check the laptop's internet connection.
- A private registry isn't supported: HomeCloud has no place to enter its password.
- Wait a minute, then press **Start** (instance) or **Retry** (service). Within a minute of a failed download you get the same
  error again without a new try.

While it is downloading the state says "Downloading image …". Big images can take minutes.

## I can't open my service in the browser
Check these in HomeCloud, in this order:

1. The service's page says **Internal only**: its subnet isn't public, or its image has no port. Create it again in a public
   subnet. For your own image use a template with `Port`.
2. The service is **steady**, not scaling or failed. With no running copies the load balancer answers 404.
3. The address has the whole path: `http://127.0.0.1:8088/svc/<name>/`.
4. On a phone or another device: Tailscale is on, and the address is `https://<laptop>.<tailnet>.ts.net:8443/svc/<name>/`.
5. The page opens without styles or images: the app uses absolute paths such as `/style.css`. It must use relative ones.

An **instance** can't be opened from outside its VPC. Run the app as a service instead.

## Two instances can't reach each other
In HomeCloud check:

1. **Same VPC?** Different VPCs are always isolated.
2. **Name or IP?** `<name>.home.internal` works only inside the target's own subnet. From another subnet use the private IP
   from its page. An instance can get another IP after a restart.
3. **Security group?** If the target's subnet has one, it needs a rule for your port and the source subnet.
4. **App listening?** It must listen on `0.0.0.0` and the right port.

Run **Reachability** on the VPC's page. If it says reachable, the network is fine and the app is the problem. If it says "A
security group rule allows … but nothing answered within 3 seconds", try again in a moment.

## An instance has no internet
In HomeCloud an instance in a **data** subnet has no internet on purpose, so it can't download packages or call an API. Use a
**private** subnet for that: it can go out, and nothing can come in.

If the app only needs HomeCloud's parameters, secrets, queues, topics or AppConfig, leave it in the data subnet and turn on
**VPC endpoints** on the VPC's page.

To test, open the VPC, tab **Reachability**, and check from the subnet to the internet. If a public or private subnet has no
internet either, check the laptop's own connection.

## "Environment: parameter or secret does not exist"
HomeCloud checks `ssm:` and `secret:` values before it starts anything: "Environment DB_PASSWORD: secret db-password does not
exist. Create it in Secrets Manager first." Create it, or fix the spelling. A parameter needs its full path, such as
`ssm:/web/db-url`.

Related messages:

- "Secret db isn't JSON, so it has no field "password"": use `secret:db` without `#password`, or store the secret as JSON.
- "Waiting for its environment: …": the value could not be read when the container was made. If its KMS key is disabled,
  enable it on the **KMS keys** page. HomeCloud tries again every 30 seconds.

## "Too many attempts" or "That code is not right" at sign-in
HomeCloud blocks guessing.

- "Wrong username or password.": after 5 wrong tries you must wait 15 minutes.
- "That code is not right. Check the time on your phone.": turn on automatic time on the phone, and use a fresh code. Each
  code works once.
- "Too many wrong codes. Try again in 15 min.": wait. The wait doubles each time, up to 24 hours. The owner can clear it by
  restarting hc-api: `docker restart hc-api` in WSL.
- "This user is disabled. Ask an admin.": an Admin must enable you on **Users & access**.

Lost password or phone: see the commands `reset-password` and `reset-totp` in the guide to users and security.

## The Console says "hc-api is unreachable" or doesn't load
The HomeCloud Console can't reach its control plane. Your instances and services keep running; only management is paused.

1. Wait a minute: hc-api may be restarting after an update. Press **Retry**.
2. From another device: is Tailscale on, there and on the laptop?
3. On the laptop, in WSL, look at the containers and the log, then start what is missing:

```bash
docker ps --format '{{.Names}} {{.Status}}'
docker logs hc-api --tail 50
docker restart hc-api
```

If all containers are healthy but `http://127.0.0.1:3000` doesn't open, restart the fix for WSL's localhost:
`sudo systemctl restart hc-loopback-fix`.

## "Hardware numbers are late" or the Hardware page is empty
HomeCloud gets the hardware numbers from hc-agent, a program on Windows. The banner "Hardware numbers are late" appears when
the last report is over 20 seconds old.

Usually Windows is short of memory for a moment, for example while the Assistant loads its model. Close big programs and
wait a minute. If it lasts, open **Hardware → Restart a platform service**, choose **hc-agent** and press **Restart**. If the
agent no longer answers at all, restart it in PowerShell on Windows (as administrator if it is refused):

```powershell
Stop-ScheduledTask HomeCloud-Agent
Start-ScheduledTask HomeCloud-Agent
```

Its log is `C:\ProgramData\HomeCloud\logs\hc-agent.log`. "cannot push snapshot" there means hc-api can't be reached. Your
instances and services aren't affected.

## The laptop or the Console is slow
HomeCloud runs on a laptop with about 7.4 GB of usable RAM, so memory is the usual cause. Look at the **Hardware** page: is the
Windows RAM or the WSL2 memory nearly full?

- Close browsers and other big programs on Windows.
- Stop instances you don't need. **Metrics & dashboards** shows which containers use the most RAM.
- The Assistant's model uses memory for 30 minutes after the last question.
- Check the power mode: **Eco mode** and "Power saver" make the CPU slower.
- Disk full? Use **Clean up** on the Hardware page.

If one part seems stuck, use **Restart a platform service** on the Hardware page.

Memory is a limit of this laptop, not something HomeCloud can fix: 8 GB is shared by Windows, the browser and HomeCloud.
One 8 GB module is fitted and the second slot is free; the laptop takes up to 32 GB.

## The laptop was off, or HomeCloud was down for hours
Look at the battery chart on the **Hardware** page or in **Metrics**. If the laptop ran on battery before it went off, wall
power was lost: the battery lasts about 4 hours, Windows shuts down when it is nearly empty, and the laptop doesn't switch on
by itself when power returns. Keep the charger in a socket that stays on, and create the alarm **Running on battery**
(Alarms → Create alarm), so your phone tells you after 5 minutes. HomeCloud starts by itself when the laptop is on again.

## A part of HomeCloud is red or down
The dots on the HomeCloud **Overview** page show the health of its parts.

- **docker** down: start WSL and Docker. The Windows task `HomeCloud-WSL` normally does this at boot.
- **hc-agent** degraded or down: the Windows task `HomeCloud-Agent` isn't reporting.
- **hc-netd** down: new firewall rules aren't applied. Restart it on the **Hardware** page.
- **hc-lb** down: services can't be opened in the browser. Restart it there too.
- **console** down: the website container isn't answering. Restart `hc-console` there too.
- **internet names** Slow: HomeCloud can't look up internet names, so email, AWS and backups stop. See "I get no
  emails" below. This dot only shows when AWS is connected.

Bucket storage, metrics, logs, KMS and queues show their state on their own pages, for example "KMS (hc-kms) is not
answering". Restart `hc-kms`, `hc-sqs`, `hc-garage`, `hc-metrics` or `hc-logs` on the **Hardware** page under "Restart a
platform service".

## A stack failed: ROLLBACK_COMPLETE or DELETE_FAILED
When a HomeCloud stack can't be created, everything it made is removed and its status is `ROLLBACK_COMPLETE`. The line under
the status and the **Events** tab say why, for example "Overlaps home-vpc (10.10.0.0/16)" or "Not enough memory". Fix the
template and press **Update**, or delete the stack.

- `UPDATE_ROLLBACK_COMPLETE`: the update failed and the old version was put back. The stack works as before.
- `DELETE_FAILED`: something can't be removed, often a bucket with files in it. Empty it, then delete the stack again.
- "hc-api restarted during this operation": deploy the stack again, or delete it.

For a problem in the file itself, **Check and preview** lists every mistake at once under "Fix these first".

## I get no emails, or "AWS refused the key: getaddrinfo EAI_AGAIN"
SES is fine: HomeCloud can't look up internet names, so it never reaches AWS. Email, AWS stacks and backups all stop, while
the containers look healthy. The **Overview** page then shows **internet names** as Slow (amber) in the Platform row.

1. Check that the laptop itself is online.
2. Restart **hc-api** on the **Hardware** page under "Restart a platform service".
3. If it comes back after a laptop restart, run `scripts/windows/setup-host.ps1` once. It makes Docker wait for WSL's name
   server, which is the usual cause.

## AWS errors: wrong account, not authorized, or backups "not ready"
What HomeCloud's AWS messages mean:

- "No AWS key on this host yet": run `./scripts/aws-credentials.sh` in WSL, then start hc-api again.
- "This key belongs to account …": the key is from another AWS account. Use your personal account's key.
- "it has no HomeCloud permissions" or "AWS said no": deploy or update `hc-guardrails` yourself in the AWS console, region
  ap-south-1.
- "Deploy hc-backup on the AWS stacks page first." or "Set a backup passphrase first.": do that, and the Backups page
  becomes ready.
- "Set the Tailscale auth key first, so burst-1 can join your tailnet.": paste the key on the AWS stacks page.
- "This version is older than the one running now" (Updates page): push your commits, wait a few minutes for GitHub to build
  them, then press **Check now**.
- "hc-updater isn't answering" (Updates page): check the container with `docker logs hc-updater --tail 50`.

## The Assistant is slow or doesn't answer
If the HomeCloud Assistant page says **loading**, hc-ai is fine: it's loading the AI model. Wait 1 to 4 minutes and don't
restart it, because then the loading begins again.

The HomeCloud Assistant is a small model on the laptop's GPU.

- "Loading the model": normal for the first question after 30 idle minutes. It usually takes less than a minute.
- "The Assistant is answering another question": it answers one at a time.
- "That's 20 questions in 10 minutes": wait a few minutes.
- "hc-ai has lost the GPU": HomeCloud restarts it by itself. Try again in a minute. If that keeps happening, run
  `wsl --shutdown` on Windows, then `Start-ScheduledTask HomeCloud-WSL` (HomeCloud is down for a few minutes).
- "Stopped: the answer took longer than 90 s": ask a shorter question.
- "hc-ai is not running": if its container is stopped, HomeCloud starts it again by itself, or you restart **hc-ai** on the
  Hardware page. If the container doesn't exist, use the command on the Assistant page.

It is a small model and can be wrong. Check important facts on the Console page itself.
