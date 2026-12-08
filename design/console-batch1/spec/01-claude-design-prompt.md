# Claude Design prompt: HomeCloud Console

How to use it: copy everything inside the box below into Claude Design. Start with the first
**priority batch**. After it's done, ask for the next batch in the same conversation, so the design
system stays consistent.

All names, numbers and data in the prompt are **fake sample data**.

---

````text
You are designing the web UI for "HomeCloud Console". It's a personal, self-hosted mini-AWS that runs on
one always-on laptop, plus optional real-AWS resources that the owner switches on and off.

## 1. Product in one paragraph
HomeCloud turns one laptop (Ryzen 5 4600H, 6 cores, 8 GB RAM, GTX 1650 Ti 4 GB GPU, 477 GB SSD) into a cloud
"region" called home-1. The single admin uses the Console to create VPCs and subnets, launch instances
(containers with sizes such as t.micro), run services (keep N copies alive), create S3-style buckets,
read logs and metrics (like CloudWatch), apply YAML templates (like CloudFormation), and watch or control the
laptop hardware. A "Hybrid AWS" area starts, stops and deletes real AWS CloudFormation stacks in ap-south-1
and shows what they cost. The goal is something that feels as capable as the AWS Console but is calmer,
faster, and friendlier to someone who is learning cloud concepts.

## 2. User
One technical admin (a software engineer learning AWS), who uses the Console on a laptop/desktop browser
and, for quick checks and alerts, on a phone. They are comfortable with terms like VPC, CIDR and
instance, but they appreciate short inline explanations ("what is this?") for learning.

## 3. Design principles
1. Familiar to AWS users: region selector, resource IDs (vpc-7f3a91, i-0c44de), tags, resource tables,
   detail pages with tabs. But less cluttered than AWS.
2. "Wish vs reality" is visible: every resource shows Desired vs Actual state and a status pill
   (Pending, Running, Stopping, Stopped, Failed, Drifted).
3. Resource budget always in view: a slim top-bar meter shows RAM / CPU / Disk used vs the HomeCloud limit,
   so the user knows before launching whether something fits. Show warnings instead of failing silently.
4. Local vs AWS is clear at a glance: local resources use a green "home-1" badge, AWS resources an orange
   "ap-south-1" badge, and any AWS resource shows its cost per hour next to it.
5. Learn-as-you-go: small "ⓘ" popovers explain the concept with the matching AWS name
   ("Subnet: a slice of your VPC's addresses. AWS: Subnet").
6. Safe by default: destructive actions (terminate, delete stack, reboot host) need a confirm dialog where the
   user types the resource name. AWS actions show the estimated cost before confirming.
7. Dense but readable. Dark mode first, with a light mode too. Monospace for IDs, CIDRs and logs.

## 4. Visual direction
- Style: modern infrastructure console (think Linear / Vercel / Grafana level of polish), not a copy of
  the AWS Console.
- Dark theme: near-black blue-grey background, slightly lighter cards, 1px subtle borders, 8px radius.
- Accent colours: green = home-1 / healthy, orange = AWS / cost, purple = control plane / templates,
  red = failed / alarm, amber = warning / pending, blue = network / Tailscale.
- Type: Inter (or a similar system sans) for UI, JetBrains Mono for IDs, CIDRs and logs.
- Icons: a simple line icon set (Lucide style). One icon per service in the left nav.
- Charts: thin line and area charts, a 15 min / 1 h / 24 h / 7 d time picker, hover tooltips.
- Accessibility: WCAG AA contrast, status is never shown by colour alone (icon + text), and the whole UI
  works by keyboard.

## 5. Layout shell
- Left sidebar (collapsible) with groups:
  Overview · Hardware
  NETWORK: VPCs, Subnets, Security groups, DNS
  COMPUTE: Instances, Services, Images, Volumes
  STORAGE: Buckets
  OBSERVE: Logs, Metrics & Dashboards, Alarms, Audit log
  BUILD: Templates (Stacks)
  HYBRID AWS: AWS stacks, Costs & Budgets
  Settings
- Top bar: region switcher (home-1 | ap-south-1 | All), global search / command palette (Ctrl+K, e.g. "launch
  instance", "i-0c44de"), resource meter (RAM 3.1/7.4 GB, CPU 22%, Disk 41%), alarm bell with count,
  Tailscale-connected indicator, user menu.
- Main area: page header (title, short explainer, primary action button), filters, then content.
- Right-side slide-over panel used for create forms and quick details, so the user never loses context.

## 6. Screens to design (with key content and states)

### A. Overview (home)
- Health strip: platform services (hc-api, Traefik, Garage, VictoriaLogs, VictoriaMetrics), each with a status dot.
- Cards: Instances (running/stopped), Services (healthy/unhealthy), Buckets (count, total GB),
  Open alarms, AWS spend this month vs budget (e.g. $3.42 of $10), active AWS stacks with $/hour.
- Small charts: host CPU and RAM over the last hour.
- "Recent activity" list from the audit log (who / what / when / result).
- Empty state for the first run: "Create your first VPC", a 3-step getting-started checklist.

### B. Hardware (the laptop itself)
- Live tiles that refresh every 2 s: CPU per core (6 small bars) + temperature, RAM (used / reserved /
  free), GPU (use %, VRAM 0.4/4 GB, temperature), Disk (used/free, per-bucket/volume breakdown, SSD health),
  Battery (%, charging, "on battery" warning, because the battery is the UPS), Network in/out, uptime,
  pending OS updates.
- Controls with confirms: Eco mode toggle (pause non-essential services), CPU profile (Power saver /
  Balanced / Performance), Clean up (shows how many GB it frees before you confirm), Restart platform service,
  Reboot / Shut down host (danger zone; type the hostname "homecloud-01").
- Workload limits: sliders for the max RAM and CPU that all workloads may use.

### C. VPCs and Subnets
- VPC list: name, ID, CIDR, subnets count, region badge, tags.
- VPC detail: a visual CIDR map, a horizontal bar of the /16 block with the /24 subnets drawn as
  coloured segments and free space shown as gaps. Tabs: Subnets, Security groups, Resources inside,
  Tags, Events.
- Create VPC slide-over: name, CIDR input with a live helper ("10.10.0.0/16 = 65,536 addresses ·
  no overlap ✓" or "overlaps home-vpc ✗"), with presets.
- Create Subnet: pick a VPC, a CIDR suggestion of the next free /24, and a type (Public / Private / Data) with a
  one-line explanation of each.

### D. Security groups
- A rules table (inbound / outbound): protocol, port range, source (CIDR or another SG), description.
- A "Who can reach this?" mini diagram.

### E. Instances (EC2-like)
- Table: name, ID, state pill, size, image, subnet, private IP, region badge (home-1 or ap-south-1 for burst
  EC2 with $/hour), uptime, CPU sparkline. Bulk actions: start, stop, reboot, terminate.
- Launch wizard (one page, sectioned, with a summary sidebar): name, image (our "AMI" list), size cards
  (t.nano 0.25 vCPU/128 MB … g.small with GPU), network (VPC → subnet → security group), storage
  (attach volume), tags, and a "Fits in budget?" check that shows RAM after launch, e.g. "3.1 → 3.4 of 7.4 GB ✓".
- Instance detail tabs: Details, Monitoring (CPU/RAM/net charts), Logs (live tail), Networking,
  Storage, Events (desired vs actual history), Tags. Header actions: Connect (web terminal),
  Start/Stop, More.

### F. Services (ECS-like)
- Table: name, image:tag, desired vs running (e.g. 3/3), health, load balancer URL, last deploy.
- Detail: a big desired-count control (− 3 +), a task/copy list with health, a deployment timeline (rolling
  update progress), and an "Update image" flow that shows a rollback button.

### G. Buckets (S3-like)
- Bucket list: name, objects, size vs quota bar, created, public/private.
- Bucket browser: folder breadcrumb, drag-and-drop upload with progress, object table (name, size, type,
  modified), preview for images and text, a "Copy presigned link" with expiry choice, and delete.
- "Use with AWS CLI" helper card showing the endpoint and an example command.

### H. Logs (CloudWatch Logs-like)
- Left: log groups (one per service/instance + platform). Main: a query bar (text + level filter +
  time range), a histogram of log volume, a log stream table with timestamp, level colour, source and message
  (monospace, expandable JSON), and a Live tail toggle. Saved queries.

### I. Metrics, Dashboards and Alarms
- Metric explorer: choose a resource → metric → chart, add it to a dashboard.
- Dashboards: a grid of charts, editable.
- Alarms list: name, condition ("CPU > 80% for 5 min"), state (OK / ALARM / INSUFFICIENT DATA),
  last triggered, notification target (phone via ntfy).
- Create alarm slide-over with a preview chart showing the threshold line.

### J. Audit log (CloudTrail-like)
- A filterable table: time, actor, action (e.g. RunInstance, DeleteBucket, CreateStack), resource,
  result, source IP (Tailscale device name). The detail drawer shows the request and response JSON.

### K. Templates / Stacks (CloudFormation-like)
- Stacks list: name, status (CREATE_COMPLETE, UPDATE_IN_PROGRESS, ROLLBACK_COMPLETE…), resources
  count, last updated, region badge.
- Create stack: a YAML editor with syntax highlighting and validation errors inline, or upload a file. Before
  applying, a "Change set" preview lists what will be added / changed / removed.
- Stack detail tabs: Events (timeline), Resources (links to each resource), Outputs, Template.

### L. Hybrid AWS: stacks
- An account card: AWS account (masked ID), region ap-south-1, connected ✓, credits / budget meter.
- Stack cards (hc-guardrails, hc-network, hc-backup, hc-burst, hc-labs-*): what's inside, state, the
  "Always on / On demand / Create → delete" badge, cost per hour and month-to-date, buttons Create / Stop /
  Start / Delete, and an "Auto-stop at 23:00" toggle.
- The confirm dialog for AWS actions shows the estimated cost per hour and per day.
- A "Cost traps" info panel (NAT Gateway, EKS, idle public IPv4, forgotten load balancers).

### M. Costs and Budgets
- Month-to-date spend, forecast, budget progress (50/80/100% markers), spend by stack (bar chart),
  spend by day (line), and "running right now" with $/hour. A note that data refreshes once a day.
- For local resources: "Equivalent AWS price" next to each resource (an educational comparison).

### N. Settings
- Profile and 2FA, API keys for the hc CLI (create / revoke, shown once), notification targets, limits and
  quotas, retention days for logs and metrics, AWS connection, backup schedule, theme.

## 7. Global components to define
Status pill · region badge · resource ID chip (click to copy) · CIDR input with validation · resource
meter · sparkline · time-range picker · data table (sort, filter, column chooser, bulk select,
pagination) · empty states with a learning tip · confirm dialog with type-to-confirm · toast notifications ·
slide-over panel · code/YAML editor · log line · cost tag · "ⓘ learn" popover · skeleton loaders.

## 8. States to show for key screens
Loading (skeleton), empty (first use), normal, error (hc-api unreachable: a banner with retry), warning (RAM
almost full: launch disabled with an explanation), and a long-running action (stack creating, with progress).

## 9. Mobile (phone) view
A simplified layout: Overview, Alarms, Hardware tiles, AWS stacks (start/stop) and Instances (start/stop).
A bottom tab bar. Big touch targets. Push notifications open the alarm detail directly.

## 10. Sample data to use (all fake)
- Host: homecloud-01, Ubuntu 24.04, uptime 12 d 4 h, CPU 22%, 61 °C, RAM 3.1 / 7.4 GB, GPU 3%, 46 °C,
  disk 212 / 477 GB, battery 80% charging.
- VPC home-vpc vpc-7f3a91 10.10.0.0/16 · subnets public 10.10.1.0/24, private 10.10.2.0/24, data 10.10.3.0/24.
- VPC aws-vpc vpc-0e1d22 10.20.0.0/16 (ap-south-1).
- Instances: web-1 i-0c44de t.micro running · tools i-19ab07 t.nano stopped · burst-1 i-0aws9f
  (ap-south-1, spot, $0.012/h) running.
- Service: svc-web nginx:1.27-alpine desired 3, running 3, healthy.
- Buckets: photos (1,284 objects, 3.2 / 5 GB), backups (42 objects, 18 GB).
- Alarms: "Host CPU > 80% 5 min" OK; "Disk > 85%" OK; "svc-web unhealthy" ALARM (2 min ago).
- AWS: budget $10, spent $3.42, forecast $6.10; stacks hc-guardrails, hc-network, hc-backup
  (CREATE_COMPLETE), hc-burst (running, $0.012/h).

## 11. Deliverables
1. The design system: colour tokens (dark + light), type scale, spacing, radius, the components from section 7.
2. High-fidelity screens, desktop at 1440 px, for every screen in section 6.
3. Phone screens (390 px) for section 9.
4. A clickable prototype of these flows: (a) create a VPC → subnet → launch an instance that fits the budget;
   (b) an alarm fires → open it → view logs → restart the service; (c) start the hc-burst AWS stack → see its cost →
   stop it.
5. Hand-off notes: component names and props, so a developer can build it in React + Tailwind (shadcn/ui).

## Priority batches
- Batch 1: design system + shell + Overview + Hardware.
- Batch 2: VPCs/Subnets/Security groups + Instances (with launch wizard).
- Batch 3: Services + Buckets + Logs.
- Batch 4: Metrics/Dashboards/Alarms + Audit log + Templates/Stacks.
- Batch 5: Hybrid AWS + Costs + Settings + Mobile.
Start with Batch 1.
````
