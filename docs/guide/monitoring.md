# Monitoring: metrics, logs, alarms and notifications

## See CPU and memory graphs
Open **Metrics & dashboards** in HomeCloud (AWS: CloudWatch Metrics). It has three tabs:

- **Automatic dashboard:** laptop CPU and RAM, healthy copies per service, the containers that use the most RAM and CPU,
  and the battery.
- **Custom dashboards:** pages of charts you choose.
- **Explorer:** pick one metric, or type a query in MetricsQL (like PromQL).

Pick a time range from 15 minutes to 7 days. Metrics are collected every 15 seconds and kept for **30 days**. While the
laptop runs on battery, container CPU and RAM are read every 60 seconds.

## Names of the metrics for queries and alarms
The main HomeCloud metrics for a query in the Explorer, a dashboard or an alarm of the kind "Any metric":

| Metric | Meaning |
|---|---|
| `hc_host_cpu_percent` | laptop CPU, 0 to 100 |
| `hc_host_memory_used_ratio`, `hc_host_disk_used_ratio` | RAM and C: drive, 0 to 1 |
| `hc_host_battery_percent`, `hc_host_on_battery` | battery charge; 1 during a power cut |
| `hc_container_cpu_cores`, `hc_container_memory_bytes` | per container (label `name`) |
| `hc_instance_up` | 1 while an instance that should run is running |
| `hc_service_healthy_copies`, `hc_service_desired_copies` | per service (label `service`) |
| `hc_volume_used_bytes`, `hc_bucket_bytes` | storage used |
| `hc_backup_last_success_timestamp` | time of the last good backup |

Example, the five busiest containers:

```promql
topk(5, max by (name) (hc_container_cpu_cores))
```

## Make my own dashboard
In HomeCloud open **Metrics & dashboards → Custom dashboards** and create a dashboard (AWS: CloudWatch dashboard). Start empty or from
a template: Laptop basics, Containers, or Services. Then press **Add widget**: choose a metric or write your own query, set
how the numbers are shown (percent, bytes, CPU cores and so on), and optionally a dashed line, for example an alarm
threshold.

You can also find a metric in the **Explorer** and press **Add to dashboard**. Drag the boxes to move and resize them.
Limits: 50 dashboards, 24 widgets per dashboard, names up to 60 characters.

## Search the logs of a service or instance
The HomeCloud **Logs** page (AWS: CloudWatch Logs) holds everything that instances, service copies and HomeCloud itself
print. Logs are kept for **7 days**.

1. Under **From** pick a service, an instance, a part of HomeCloud (hc-api, hc-lb, hc-garage, hc-netd, hc-console) or
   Everything.
2. Type words to look for, such as `error`, or a LogsQL query such as `error OR timeout`.
3. Pick a range from 15 minutes to 7 days and press **Search**.

It shows up to 300 lines and a small chart of lines over time. Click a line to see it in full. **Live tail** refreshes
every 3 seconds. The last lines are also on the **Logs** tab of each instance and service.

To keep logs longer than 7 days, turn on the log archive on the Backups page.

## Create an alarm
Open **Alarms → Create alarm** in HomeCloud (AWS: CloudWatch Alarms). Pick what it watches, check the number and how many
minutes it must last (0 to 120), and save. The form shows a preview chart with your threshold.

Alarms are checked every 30 seconds. States:

- **OK:** the value is fine.
- **PENDING:** the value is bad, but not yet for long enough.
- **ALARM:** it fired, and you were notified. You are notified again when it is OK.
- **NO DATA:** nothing measures the value, for example because the resource was deleted.

Click an alarm for its chart and history. **Pause** stops it without deleting it.

## Kinds of alarms you can create
HomeCloud has these alarm kinds with sensible defaults that you can change:

| Kind | Fires when (default) |
|---|---|
| Service has missing copies | fewer healthy copies than wanted, for 1 minute |
| Instance is down | an instance that should run isn't running, for 1 minute |
| Laptop RAM almost full | above 90 % for 5 minutes |
| Laptop disk almost full | C: above 90 % for 10 minutes |
| Battery low | below 20 % for 1 minute |
| Running on battery | on battery for 5 minutes: the charger is unplugged or the power is out |
| Volume over its size limit | more used than the limit, for 1 minute |
| Bucket almost full | more than 90 % of its limit, for 1 minute |
| Any metric | your own query compared with a number |

An alarm for a late backup: kind "Any metric", query `time() - hc_backup_last_success_timestamp`, `>` `93600` (26 hours).

## Get alarms on my phone
HomeCloud pushes alarms to your phone with the free app **ntfy**, over Tailscale. Set it up once:

1. Install ntfy on the phone. Tailscale must be on.
2. On Windows, publish the push service (setup-host.ps1 also does this):

   ```powershell
   tailscale serve --bg --https=10443 http://127.0.0.1:2586
   ```

3. In the Console open **Settings → Alerts**. Copy the address under "Subscribe in the ntfy app".
4. In ntfy: Subscribe → "Use another server" → paste the address.
5. Set the **Console address** there to `https://<laptop>.<tailnet>.ts.net` and press **Save**, so tapping a push opens the
   Console. If you open Settings on the phone, it fills in by itself.
6. Press **Send test push**.

Keep the topic name private: anyone who knows it and is on your tailnet can read your alarms.

If tapping an old push shows "127.0.0.1 refused to connect", it was sent while the Console address was
`http://127.0.0.1:3000`. On the phone that means the phone itself. HomeCloud no longer accepts or uses that address: save
your Tailscale address, and new pushes open the Console.

## Get alarms and the health report by email
HomeCloud can email alarms and the health report that it makes at 00:00 and 12:00 (India time). It uses Amazon SES in your own AWS
account, so AWS must be connected first (AWS stacks page).

1. In the AWS console, region ap-south-1: Amazon SES → Identities → create and verify your email address.
2. Update the stack `hc-guardrails` yourself in the AWS console, with **SesIdentity** = your address.
3. In HomeCloud: **Settings → Alarm email + health reports**, fill in From and To, press **Turn on**, then **Send test email**.

At most 20 alarm emails are sent per hour. While SES is in its sandbox, both addresses must be verified. The full steps
are in `docs/runbooks/health-sweep.md`.

## Send an alarm to a queue or a web address
A HomeCloud alarm can also publish to a topic (AWS: an SNS alarm action). Create the topic on the **Topics** page, add
subscriptions (your phone, a queue or a web address), then choose it under "Also publish to a topic" when you create the
alarm.

The message is JSON with the alarm's name, state (ALARM or OK), value, target and threshold. A script can read it from the
queue and act on it. Your phone and email are still notified as usual.

## Automatic health check of HomeCloud itself
At 00:00 and 12:00 India time HomeCloud checks its own parts: every platform container, Docker, hc-agent on Windows, the
firewall helper hc-netd, the load balancer, the Console and, when AWS is connected, whether internet names can be looked
up. If a platform container is down or unhealthy it restarts it (not hc-api or
hc-ai), at most 3 times a day each, and checks that it came back. It never touches your instances or services.

A problem that comes back for the third time in 7 days is not fixed again: you get a push to your phone. After you fix the
cause, start the count again with `docker exec hc-api node src/cli.ts ops-clear --signature <failure>` (the failure's name
is in the push and the report email). See the last result, or run a check now, in WSL:

```bash
docker exec hc-api node src/cli.ts ops-status
docker exec hc-api node src/cli.ts ops-sweep --wait
```

The dots on the **Overview** page show the health right now.
