# Getting around the HomeCloud Console

## Console pages: overview of the menu
The HomeCloud Console menu is grouped like the AWS console:

- **Top:** Overview, Hardware
- **Compute:** Instances (EC2), Services (ECS), Auto Scaling groups, Images (AMI)
- **Storage:** Buckets (S3), Volumes (EBS), Backups (AWS Backup)
- **Networking:** VPCs, Subnets, Security groups, DNS (Route 53)
- **Security & identity:** Users & access (IAM), KMS keys, Secrets (Secrets Manager)
- **Management:** Templates (Stacks) (CloudFormation), Parameter Store, AppConfig, Audit log (CloudTrail)
- **Monitoring:** Metrics & dashboards, Logs, Alarms (CloudWatch)
- **App integration:** Queues (SQS), Topics (SNS)
- **AI:** Assistant (Amazon Q)
- **Hybrid AWS:** AWS stacks, Costs & budgets
- **Bottom:** Updates, Settings

Press **Ctrl K** (or click the search box) and type a page name to jump to it. On a phone, the menu button opens the
same list, and five pages have tabs at the bottom: Overview, Audit, Hardware, AWS, Instances.

## Compute, storage and networking pages: what each one does
In the HomeCloud Console:

- **Instances:** launch, start, stop, reboot and terminate single containers.
- **Services:** keep 1 to 10 copies of an app running behind the load balancer; scale, deploy, roll back.
- **Auto Scaling groups:** change a service's number of copies automatically from its CPU use.
- **Images:** the catalog of ready images, with a Launch button.
- **Buckets:** files and photos, share links, access keys, size limit, versioning.
- **Volumes:** disks for instances whose data survives the instance.
- **Backups:** nightly encrypted backups to your AWS bucket, restore drill, log archive.
- **VPCs:** private networks. Open one for its subnets, security groups, reachability check and firewall.
- **Subnets** and **Security groups:** lists across all VPCs. You create them inside a VPC.
- **DNS:** every `home.internal` name, and records you add.

## Security, management and monitoring pages: what each one does
In the HomeCloud Console:

- **Users & access:** invite people, set their role, disable or delete them.
- **KMS keys:** the keys that encrypt parameters, secrets and API keys.
- **Secrets:** passwords with versions and one-click rotation.
- **Templates (Stacks):** build or delete a whole setup from one YAML file.
- **Parameter Store:** settings your apps read when they start.
- **AppConfig:** feature flags and JSON settings, rolled out gradually.
- **Audit log:** every sign-in and change, who did it and from where. You can search and filter it.
- **Metrics & dashboards**, **Logs**, **Alarms:** graphs, log search, and rules that notify you.
- **Queues**, **Topics:** message queues, and publish-once-deliver-to-many.
- **AWS stacks**, **Costs & budgets:** the real AWS account.
- **Updates:** install new HomeCloud versions. **Settings:** your account, devices, notifications and API keys.

## What the top bar shows
The top bar of the HomeCloud Console has:

- **RAM meter:** memory used inside the WSL2 virtual machine (HomeCloud plus your instances and services). Wide screens
  also show the laptop's CPU and disk use.
- **Bell:** the number of alarms that are firing now. Click it for the list.
- **Theme button:** dark or light. The choice is saved in this browser.
- **Your initials:** Settings and Sign out.

Banners under the top bar tell you when hc-api can't be reached, when hardware numbers are late, when the WSL2 memory is
92 % full or more, when the laptop runs on battery, and when your role is Read-only.

## Resize, move and reset boxes on a page
Boxes and charts in the HomeCloud Console work like the widgets on the AWS Console home page. You can collapse a box,
maximize it, or drag its bottom corner to resize it. Double-click that corner to go back to the default size. In grids
(Metrics & dashboards, Hardware, Costs) you can also drag a box by its grip to another place. Sizes and order are saved
in your browser. **Reset to default layout** on the page puts everything back.

## Hardware page: control the laptop from the Console
The HomeCloud **Hardware** page shows the laptop live (every 2 seconds while you watch): CPU per thread, Windows and WSL2
RAM, GPU, disk and SSD health, battery, network, uptime. From it you can:

- turn on **Eco mode** (Windows power mode "Power saver"), or pick Power saver, Balanced or Performance;
- **Clean up** unused Docker images and old build cache. It never touches your instances,
  services or volumes;
- **restart a platform service**, such as hc-agent (on Windows), hc-lb, hc-garage or hc-metrics;
- change the **workload limits** (RAM and CPU for all your instances and services);
- **reboot or shut down** Windows. You type the hostname to confirm, and can cancel for 60 seconds.

CPU temperature is not shown. The data comes from hc-agent, a small program on Windows.

## Open the Console on my phone or another device
HomeCloud has no open ports on your network or the internet. Other devices reach it over Tailscale. Install Tailscale on
the device, sign in to the same tailnet, and open `https://<laptop>.<tailnet>.ts.net`.

Three addresses are published to the tailnet by `scripts/windows/setup-host.ps1`:

| What | On the laptop | From other devices |
|---|---|---|
| Console | `http://127.0.0.1:3000` | `https://<laptop>.<tailnet>.ts.net` |
| Your services | `http://127.0.0.1:8088` | port `8443` |
| Alarm pushes (ntfy) | `http://127.0.0.1:2586` | port `10443` |

To publish the Console again by hand, run this on Windows:

```powershell
tailscale serve --bg --https=443 http://127.0.0.1:3000
```

## Ask HomeCloud: the Assistant and the help chat
The HomeCloud Assistant answers questions about HomeCloud from its own documents and can check live status. The **Ask
HomeCloud** button on every page opens it as a small chat that knows which page you are on. The **Assistant** page is
the full view.

It is a small AI model on the laptop's GPU, so nothing is sent to the internet. It can write a stack template for you,
but it can't change anything. Limits: one question at a time, 20 questions per 10 minutes per person, 4,000 characters
per question, 90 seconds per answer. After
30 idle minutes the model leaves memory, so the next question first shows "Loading the model".

The first time, press **Download models** on the Assistant page (about 2.3 GB). If the page says the
Assistant isn't running, read the line under it. A stopped hc-ai is started again by HomeCloud, or by you on **Hardware →
Restart a platform service → hc-ai**. Only if its container doesn't exist, create it in WSL:

```bash
cd ~/homecloud && docker compose -f stacks/console.yml --profile ai up -d hc-ai
```
