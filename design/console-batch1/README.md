# Handoff: HomeCloud Console — Batch 1 (design system · shell · Overview · Hardware)

## Overview
HomeCloud Console is the web UI for a personal, self-hosted "mini-AWS" running on one laptop (`homecloud-01`, region `home-1`) plus optional real AWS resources in `ap-south-1`. Batch 1 covers the design system, the app shell (sidebar, top bar, command palette, mobile layout), the **Overview** page, the **Hardware** page, a minimal **Alarms** list, global states (loading / empty / error / warning / session-expired / on-battery) and a **Design system** reference page. Later batches (VPCs, Instances, Services, Buckets, Logs, Metrics, Templates, Hybrid AWS, Costs, Settings) are shown as placeholder pages.

Target stack per the product spec: **React + Tailwind + shadcn/ui**. Icons: **Lucide**. Fonts: **Inter** (UI) + **JetBrains Mono** (IDs, CIDRs, numbers, logs).

## About the design files
`HomeCloud Console.dc.html` is a **design reference built in HTML** — a clickable prototype showing intended look, copy and behaviour. It is **not production code**. Recreate it in the target codebase with its own component patterns (shadcn/ui primitives, Tailwind tokens, React state/data layer). Everything in the prototype is **fake sample data**.

Open the file in a browser to explore. `Ctrl/Cmd+K` opens the command palette; type `Demo:` to switch between the global states.

## Fidelity
**High-fidelity.** Colours, type, spacing, radii, copy and interaction behaviour are final. Recreate pixel-close, mapping values onto Tailwind config (tokens below).

---

## Design tokens

### Colour (CSS variables; dark is default, light via `data-theme="light"` on `<body>`)

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#0b0e14` | `#f4f6f9` | page background |
| `--surface` | `#10141c` | `#ffffff` | cards, bars, menus |
| `--surface2` | `#161b25` | `#f6f8fb` | hover rows / hover cards |
| `--surface3` | `#1d2432` | `#eceff5` | active nav, popovers, toasts, track fills |
| `--border` | `#222a38` | `#e3e8ef` | 1 px dividers |
| `--border2` | `#2f3949` | `#cbd3de` | hover borders, inputs, overlay borders |
| `--text` | `#e7ebf1` | `#161b26` | primary text |
| `--muted` | `#98a2b3` | `#5c6779` | secondary text, inactive nav |
| `--faint` | `#7a8599` | `#6f7a8d` | section labels, hints, kbd |
| `--green` / `--green-bg` | `#3ecf8e` / `rgba(62,207,142,.14)` | `#12805c` / `rgba(18,128,92,.12)` | **home-1**, healthy, OK, primary action |
| `--orange` / `--orange-bg` | `#f5a524` / `rgba(245,165,36,.14)` | `#b35a06` / `rgba(179,90,6,.12)` | **AWS / ap-south-1**, cost |
| `--purple` / `--purple-bg` | `#a78bfa` / `rgba(167,139,250,.14)` | `#6a4fd3` / `rgba(106,79,211,.12)` | control plane, templates, audit action names, platform RAM |
| `--red` / `--red-bg` | `#f3697a` / `rgba(243,105,122,.14)` | `#c8313f` / `rgba(200,49,63,.12)` | failed, ALARM, danger |
| `--amber` / `--amber-bg` | `#f4c740` / `rgba(244,199,64,.14)` | `#8f6400` / `rgba(143,100,0,.12)` | warning, pending |
| `--blue` / `--blue-bg` | `#5aa9ff` / `rgba(90,169,255,.14)` | `#1d63c9` / `rgba(29,99,201,.12)` | network, Tailscale, RAM chart, links, focus ring |
| `--primary` / `--on-primary` | `#3ecf8e` / `#06261a` | `#12805c` / `#ffffff` | primary button |
| `--shadow` | `0 12px 40px rgba(0,0,0,.5)` | `0 12px 40px rgba(20,30,50,.14)` | overlays |
| `--scrim` | `rgba(3,6,12,.6)` | `rgba(20,28,40,.45)` | modal backdrop |

Status is never colour-only: every pill has a 6 px dot + text; banners have an icon + bold lead-in.

### Typography
- UI: `Inter, ui-sans-serif, system-ui` · base **13px / 1.45**, antialiased. Links `--blue`, underline on hover.
- Mono: `'JetBrains Mono', monospace` for IDs, CIDRs, hostnames, numeric metrics, kbd, action names.
- Scale: page title 20/600 (letter-spacing −0.01em) · card/dialog title 16/600 · body 13/400 · secondary 12/400 muted · hint 11.5/400 faint · section label 11/500 uppercase, letter-spacing .08em, faint · mono value 22/600 (hardware tiles) or 24/600 (overview cards), letter-spacing −0.02em · mono small 11.5–12.5.

### Spacing · radius · elevation
- Spacing scale: 4 · 8 · 12 · 16 · 24 · 32. Card padding 14px 16px; page padding 20px 24px (desktop) / 16px 14px (mobile); grid gap 12; page section gap 16.
- Radius: 4 chips/badges · 5–6 small buttons/segmented items · 7 inputs & 32px buttons · 8 cards, banners, popovers · 10 dialogs/palette · 12 session modal · 999 pills.
- Borders 1px `--border`; overlays 1px `--border2` + `--shadow`.
- Motion: `hcIn` fade+6px rise 150–200ms ease (pages, menus, dialogs); `hcSlide` 32px from right 200ms (slide-over); shimmer 1.4s linear for skeletons; pulse 2s for the live dot; width/height transitions .4–.6s on meters/bars.
- Focus: `outline: 2px solid var(--blue); outline-offset: 1px` on all focusable elements. Whole UI keyboard-operable; `Esc` closes any overlay.

### Breakpoints (JS-measured `window.innerWidth`)
- `< 780` → **mobile**: no sidebar; drawer from hamburger; bottom tab bar; page title in top bar; meter shows RAM text only; toasts sit 84px from bottom.
- `780–1199` → **desktop compact**: sidebar; search collapses to a 32px icon button; meter shows RAM text only (no bar, no CPU/Disk); Tailscale chip hidden.
- `≥ 1200` → **wide**: full search field with placeholder + `Ctrl K` kbd; meter shows RAM bar + value, CPU %, Disk %; Tailscale chip.

---

## Shell

### Sidebar (desktop)
- Width 228px expanded / 56px collapsed (transition .18s). Background `--surface`, right border `--border`.
- Header 52px: 26px logo tile (7px radius, `linear-gradient(135deg, --green, #1f8f62)`, text "hc" 13/600 `#04140c`) + "HomeCloud" 13.5/600 and "Console" 11 faint.
- Groups (label 10.5/500 uppercase faint, padding 0 10px 4px): Overview · Hardware / **NETWORK**: VPCs, Subnets, Security groups, DNS / **COMPUTE**: Instances, Services, Images, Volumes / **STORAGE**: Buckets / **OBSERVE**: Logs, Metrics & dashboards, Alarms, Audit log / **BUILD**: Templates (Stacks) / **HYBRID AWS**: AWS stacks, Costs & budgets / Settings, Design system.
- Lucide icons: home, cpu, share-2, layout-grid, shield, globe, server, layers, box, hard-drive, database, file-text, gauge, bell, list, layout-template, cloud, dollar-sign, settings, component. 16px, stroke 1.75.
- Item: 32px tall, padding 0 10px, radius 6, gap 10. Inactive: transparent, `--muted`, 400. Active: `--surface3`, `--text`, 500. Hover: `--surface3`. Collapsed shows icon only with `title`.
- Footer: mono 11 faint "homecloud-01 · v0.4" + collapse button (chevrons-left / chevrons-right).

### Top bar (52px, `--surface`, bottom border, gap 8, padding 0 12)
1. **Region switcher** — segmented control (1px border, radius 7, 2px padding, items 26px, radius 5, mono 12/500, 7px dot): `home-1` (green dot) · `ap-south-1` (orange dot) · `All` (muted dot). Active: `--surface3` + `--text`. Filters Overview cards: `home-1` hides AWS cards, `ap-south-1` hides local cards.
2. **Search / command palette trigger** — 32px, radius 7, `--bg` with `--border`; placeholder "Search or jump to… try “launch instance” or “i-0c44de”" + kbd `Ctrl K`. Icon-only below 1200px.
3. Spacer.
4. **Resource meter** — bordered pill: `RAM` label 11/500 faint, 72×6 bar (track `--surface3`), mono value "3.1 / 7.4 GB"; `CPU 22%`; `Disk 44%`; ⓘ button. Value/bar colour: green < 75% of limit, amber ≥ 75%, red ≥ 92% (ratio is used ÷ *workload limit*, not ÷ 7.4).
5. **Tailscale** chip: blue 7px dot with 3px `--blue-bg` ring + "Tailscale".
6. **Bell** 32×32 bordered; red count badge (16px, 2px `--surface` ring) when alarms firing. Opens dropdown (360px, top 56 right 12): header "Alarms · N open", one row per alarm (pill + name + last), footer link "View all alarms →".
7. **Theme toggle** sun/moon (desktop only; also in user menu).
8. **Avatar** "AD" 32×32, `--purple-bg`/`--purple`, 12/600. Opens menu (240px): admin / admin@homecloud.local · 2FA on; Switch to light/dark mode; Settings; Design system; divider; Sign out (→ session-expired state).

### Banners (under top bar, 9px 16px, 12.5px, icon + bold lead)
- **Error** (`--red-bg`): "**hc-api is unreachable.** Showing cached data from 2 min ago. Your instances and services keep running; only management is paused." · outlined red `Retry` button → spinner "Retrying…" 1.4s → recovers, toast "Reconnected to hc-api".
- **Warning** (`--amber-bg`): "**RAM almost full (6.9 / 7.4 GB).** Launching is disabled until at least 512 MB is free. Stop an instance, or turn on Eco mode." · `Open Hardware`.
- **On battery** (`--amber-bg`): "**Running on battery.** Mains power is out. Eco mode turned on automatically; about 2 h 10 min left at current load."

### Mobile bottom tab bar
5 tabs, 48px min height, icon 20 + label 10.5/500: Overview (home) · Alarms (bell) · Hardware (cpu) · AWS (cloud) · Instances (server). Active = `--green`, inactive `--muted`. Safe-area padding bottom.

### Command palette (`Ctrl/Cmd+K`)
600px, top 14vh, radius 10, scrim. 48px input, `Esc` kbd. Results: icon + label + hint (page / action / instance / vpc / stack / demo) in mono 11 faint; first result pre-highlighted (`--surface2`); `Enter` runs it. Contents: "Go to <page>" for every nav item; actions (Launch instance, Create VPC, Turn on/off Eco mode, Switch theme); resources (web-1 · i-0c44de · t.micro · running; tools · i-19ab07 · t.nano · stopped; burst-1 · i-0aws9f · ap-south-1 · $0.012/h; home-vpc · vpc-7f3a91 · 10.10.0.0/16; hc-burst · AWS stack · running); demo state switches. Empty: "Nothing matches “…”. Try a page name, an action, or an ID like i-0c44de."

---

## Screens

### A. Overview
Max width 1280, centred, column gap 16.

**Header**: "Overview" 20/600 · "What's running on home-1 and in ap-south-1 right now." muted · right: `Hardware` secondary, `+ Launch instance` primary (disabled with tooltip in warning/error/loading: "Disabled: RAM almost full" / "Disabled: hc-api unreachable").

**Health strip** (card, flex-wrap, gap 6×22): label "PLATFORM" + ⓘ, then 5 items — 8px dot with 3px ring, mono name, status (coloured, 500), latency faint: `hc-api OK 12 ms`, `Traefik OK 3 ms`, `Garage OK 8 ms`, `VictoriaLogs OK 15 ms`, `VictoriaMetrics OK 6 ms`. Error state: hc-api red "Unreachable —". Restarting: amber "Restarting".

**Cards** (grid `repeat(auto-fit, minmax(230px,1fr))`, gap 12; card = button, padding 14 16, min-height 112, hover `--surface2` + `--border2`):
- title 12.5/500 muted + optional region badge (mono 10.5, 1px 6px, radius 4: `home-1` green / `ap-south-1` orange) + optional ⓘ right-aligned.
- value row: mono 24/600 + unit 12 muted + optional pill right.
- optional 5px progress bar · sub-line 12 faint.

| Card | Badge | Value · unit | Extra | Sub |
|---|---|---|---|---|
| Instances | home-1 | `1` running | — | 1 stopped · web-1 t.micro, tools t.nano |
| Services | home-1 | `3/3` copies running | pill Unhealthy(red) / Healthy(green); ⓘ desired-vs-actual | svc-web · nginx:1.27-alpine |
| Buckets | home-1 | `2` · 21.2 GB | bar 64% green | photos 3.2 / 5 GB · backups 18 GB |
| Open alarms | — | `1` alarm | pill ALARM(red) / OK(green) | svc-web unhealthy · 2 min ago |
| AWS spend | ap-south-1 | `$3.42` of $10 budget | bar 34% orange; ⓘ | Forecast $6.10 · refreshed daily |
| AWS stacks | ap-south-1 | `1` running · $0.012/h | pill RUNNING(orange); ⓘ | hc-burst · 3 always-on at $0 · auto-stop 23:00 |

**Charts**: label "HOST · LAST 1 HOUR" + time-range segmented `15m · 1h · 24h · 7d` (mono 12). Two cards (`minmax(300px,1fr)`): **CPU** (value mono 18/600 + "6 cores · 61 °C") area chart green; **RAM** ("limit 5.5 GB") area chart blue. Chart: 96px tall, viewBox 300×80, area fill at 14% opacity, 1.5px line (non-scaling stroke). Hover anywhere → shared vertical crosshair (`--border2`) + tooltip (`--surface3`, border2, 11.5px: "-23 min · 31%"); tooltip flips left of cursor past 60%. Axis row mono 11 faint "-1 hour … now". Point counts: 15m→30, 1h→60, 24h→96, 7d→168.

**Recent activity** card: header "Recent activity" + link "Open audit log →"; table (min-width 620, horizontal scroll on narrow): WHEN · WHO (18px initials tile) · ACTION (mono 12 purple) · RESOURCE (IdChip, click copies + toast) · RESULT pill right-aligned. Rows:
`2 min ago · alarm · AlarmStateChange · svc-web unhealthy · ALARM` / `14 min ago · admin · StartInstance · i-0c44de · OK` / `1 h ago · scheduler · StopStack · hc-labs-01 · OK` / `3 h ago · admin · CreateBucket · backups · OK` / `Yesterday · ci · UpdateService · svc-web → nginx:1.27-alpine · OK` / `Yesterday · admin · StopInstance · i-19ab07 · OK`.

**States**
- *Loading*: health strip, 6 cards and both charts replaced by shimmer skeletons (same boxes, `linear-gradient(90deg, surface 25%, surface3 50%, surface 75%)`, 200% bg, 1.4s).
- *Empty (first run)*: two cards above the stats — left: 40px green icon tile, "Welcome to home-1. Let's build your first network." 16/600, explainer, `+ Create your first VPC` primary + `ⓘ What is a VPC?` ghost; right: "GETTING STARTED · 0 OF 3" checklist (22px numbered circles → green ✓ when done, strikethrough label): Create a VPC / Add a subnet / Launch an instance. Cards show 0 with learning sub-copy; host charts hidden; activity shows one `SignIn` row.
- *Error / Warning*: banner (above) + health/launch changes.

### B. Hardware
**Header**: "Hardware" + mono chip `homecloud-01` (surface3) · "Ubuntu 24.04 · Ryzen 5 4600H · 8 GB · GTX 1650 Ti · 477 GB SSD · up 12 d 4 h" · right: pulsing green dot "Live · refreshes every 2 s". Tiles poll every 2 s.

**Tiles** (grid `minmax(290px,1fr)`, gap 12; each: title 12.5 muted, big mono 22/600, right-aligned secondary):
- **CPU** — `22%`, temp right (`61 °C`, amber if > 70). Six vertical bars (grid 6 cols, 56px tall, radius 4, track `--surface3`, fill green, amber if core > 60%, height transition .6s). Footer: "6 cores · profile **Balanced**" · mono clock text ("3.0 GHz base" / "1.8 GHz cap" / "up to 4.0 GHz").
- **RAM** — `3.1 / 7.4 GB` coloured by meter rule. 12px stacked bar: workloads (meter colour) + platform reserved 0.8 GB (purple) + free (track). Legend swatches: Workloads 3.1 GB · Platform 0.8 GB · Free 3.5 GB. Footer "Workload limit 5.5 GB · swap 0 B".
- **GPU** — `3%`, `46 °C`. "VRAM 0.4 / 4.0 GB" 6px blue bar 10%. "GTX 1650 Ti · idle · used by g.* instance sizes".
- **Disk** — `212 / 477 GB`; right: ✓ "SSD health 97%" green. 12px segmented bar + 2-col legend: System & images 135.8 (purple) · Volumes 24.0 (blue) · backups 18.0 (green) · photos 3.2 (amber) · Logs & metrics 31.0 (orange).
- **Battery** — `80%`; right: battery icon + "Charging" (green) / "On battery" (amber; tile border turns amber); ⓘ "Battery = UPS". 12px bar with a charge-limit marker at 80%. Sub: "Charge limit 80% to protect the cells · acts as your UPS".
- **Network** — "eth0 · 1 Gb/s · Tailscale 100.64.0.12"; two 40px sparklines: In (blue, "1.2 Mb/s") · Out (purple, "0.42 Mb/s").
- **System** — `12 d 4 h` uptime; rows: OS updates → amber pill "3 pending · 1 security"; Kernel `6.8.0-45-generic`; Docker `27.3.1 · 19 containers`; Lid "closed · ignored"; button `Schedule updates for 03:00` → toast.

**Controls** card (rows with 32px coloured icon tile, title 500, 12px faint description, control at right):
- **Eco mode** (zap, green) — toggle 40×22 (knob 16, left 3→21, bg `--border2`→`--green`). Confirm: "Turn on Eco mode?" body "Pauses non-essential work to save power and heat. Your instances and services keep running." list: Metrics scrape interval 15 s → 60 s · Log retention jobs paused · hc-labs-* stacks stopped · Estimated saving ≈ 6 W. Sub when on: "On · metrics every 60 s, retention jobs paused, hc-labs stopped". Eco scales displayed CPU to 60%.
- **CPU profile** (cpu, blue) — segmented `Power saver · Balanced · Performance`; "Applies within a second, no restart." Selecting confirms ("Switch to Performance?" → "The CPU may boost to 4.0 GHz. Expect more fan noise and about 8 W extra draw under load.").
- **Clean up** (hard-drive, amber) — "Unused images, stopped layers and old logs. Nothing you created." Button `Clean up 6.4 GB` → confirm with itemised list (Unused images 4.1 GB · Stopped-container layers 1.2 GB · Logs older than 7 days 1.1 GB), label `Free 6.4 GB` → disk shrinks, button becomes disabled "Nothing to clean".
- **Restart a platform service** (refresh-cw, purple) — select (hc-api / Traefik / Garage / VictoriaLogs / VictoriaMetrics) + `Restart` → confirm → health strip shows amber "Restarting" 3 s → toast "<svc> is back".

**Workload limits** card (ⓘ): slider "Max RAM for workloads" 2–6.6 GB step .1 (value mono "5.5 GB of 7.4 GB"); hint: below current use → amber "Below current use (3.1 GB) — new launches would be blocked."; > 6 → amber "Leaves under 0.6 GB headroom…"; else faint "Room for about N more t.micro instances." Slider "Max CPU for workloads" 20–100% step 5 → "≈ 4.8 cores available…". Footer `Reset` ghost + `Save limits` primary (disabled until dirty).

**Danger zone** card (red border; header red with alert-triangle): copy "These stop every instance and service. You'll be asked to type the hostname. The Console comes back on its own after a reboot (≈2 min)." Buttons outlined red `Reboot host` / `Shut down host` → type-to-confirm `homecloud-01`.

### C. Alarms (minimal, enables flow "alarm → restart")
Header "Alarms" · "Rules that watch a metric and notify your phone through ntfy. AWS: CloudWatch Alarms". Rows: state pill (64px min, centred) · name 500 + mono condition · last triggered · "→ phone (ntfy)" · for firing: `View logs` secondary + `Restart svc-web` primary (confirm "Copies restart one at a time, so the site stays up. Takes about 20 seconds." → 2.5 s later alarm flips to OK, Services card pill → Healthy, bell badge clears).
Data: `svc-web unhealthy · healthy copies < desired for 2 min · ALARM · Triggered 2 min ago` / `Host CPU > 80% · cpu_pct > 80 for 5 min · OK · Last triggered 9 d ago` / `Disk > 85% · disk_used_pct > 85 for 10 min · OK · Never triggered`.

### D. Placeholder pages (all other nav items)
Centred dashed card (max 720, dashed `--border2`, radius 12): 48px purple icon tile, title, one-line explainer, mono "AWS: <name> · designed in Batch N", `Back to Overview`.

### E. Design system page
Token swatches (name, dark/light hex, use), type scale, spacing/radius/elevation samples, component gallery (StatusPill ×6, RegionBadge, CostTag, IdChip, buttons, ResourceMeter at 3 thresholds, Sparkline + TimeRangePicker, CidrInput live, Skeleton, triggers for Toast / Popover / Confirm / Slide-over), hand-off props table.

---

## Global components

| Component | Props / behaviour |
|---|---|
| **StatusPill** | `state: pending│running│stopping│stopped│failed│drifted` (+ OK/ALARM/RUNNING/Healthy/Unhealthy variants). 11/600, padding 2px 8px, radius 999, `<colour>-bg` + `<colour>` text, 6px `currentColor` dot. pending/stopping amber, running green, stopped `--surface3`+muted, failed red, drifted purple. |
| **RegionBadge** | `region: home-1│ap-south-1`. Mono 10.5, 1px 6px, radius 4, green-bg/green or orange-bg/orange. `nowrap`. |
| **CostTag** | mono 11, outlined orange "`$0.012/h`"; educational variant outlined border2/muted "≈ $8.47/mo on AWS". |
| **IdChip** | mono 11.5, `--bg` + border, radius 5, copy icon 12 faint; click → `clipboard.writeText` + toast "Copied <id>". |
| **ResourceMeter** | `used, limit, unit, warnAt=.75, dangerAt=.92` → colour rule above; 6px bar + mono value. |
| **Sparkline / AreaChart** | `data[], max, color, height, onHover(index)`; area 14% + 1.5px line, crosshair tooltip. |
| **TimeRangePicker** | `15m│1h│24h│7d`, segmented mono 12. |
| **LearnPopover** | ⓘ 14px button (faint → text on hover). Panel 280px, `--surface3`, border2, shadow, radius 8, 12px 14px: info icon blue + title 600, body 12.5, mono muted "AWS: …". Positioned under anchor (left − 20, clamped to viewport); click-outside/Esc closes. Copy: see `TIPS` in the JS. |
| **ConfirmDialog** | `title, body, danger?, typeToConfirm?, estimatedCost?, items[]?, confirmLabel, onConfirm`. 440px, radius 10. Danger: red title icon, red button (#fff text). Items render as a bordered list `label … mono value`. Cost renders orange-bg row "Estimated cost $x/h · $y/day". Confirm disabled until typed === word. |
| **SlideOver** | right-anchored, `min(440px,100vw)`, header (title 16/600 + subtitle), scrollable body gap 18, footer right-aligned buttons, scrim click / Esc closes, `hcSlide` 200ms. |
| **CidrInput** | mono input; border `--border2` → green when valid & non-overlapping → red when invalid/overlapping. Helper: "65,536 addresses · no overlap with other VPCs ✓" / "… · overlaps home-vpc (10.10.0.0/16) ✗" / "Not a valid CIDR. Use a.b.c.d/prefix with a prefix between /8 and /28." Presets: 10.10.0.0/16 · 10.30.0.0/16 · 172.16.0.0/16 · 192.168.0.0/24. Overlap = equal network under the shorter prefix mask. |
| **Toast** | bottom-right 16px (84px on mobile), `--surface3`, border2, shadow, radius 8, 10px 14px, icon (check green / alert amber / alert red) + 12.5 text, auto-dismiss 3.6 s, stacked gap 8. |
| **Skeleton** | shimmer box, same dimensions as content it replaces. |
| **EmptyState** | icon tile, title, body, primary CTA, learn tip. |
| **Banner** | see Shell. |
| **CommandPalette** | see Shell. |
| **DataTable** (Batch 2+) | columns, rows, sort, filter, column chooser, bulk select, keyset pagination. |

Buttons: **primary** 32px, radius 7, `--primary`/`--on-primary`, 600 · **secondary** `--surface`, 1px `--border`, 500, hover `--surface2` + `--border2` · **ghost** transparent muted · **danger** outlined `--red`, hover `--red-bg` · **icon** 32×32 bordered. Small variants 26–28px, radius 6. Disabled: opacity .5, not-allowed cursor.

---

## State model (prototype)
```
view: 'overview'|'hardware'|'alarms'|'design'|<placeholder key>
theme: 'dark'|'light'            region: 'home-1'|'ap-south-1'|'all'
range: '15m'|'1h'|'24h'|'7d'      collapsed, drawer, width (resize listener)
cmdOpen, cmdQuery · bellOpen · userOpen · popover {key,x,y}
confirm {title, body, danger, type, list, cost, label, onOk} + typed
toasts [{id,text,kind}]           hover (0..1 fraction, shared by both charts)
scenario: 'normal'|'loading'|'empty'|'error'|'warning'|'session'  (prop or override)
hardware: eco, profile, ramLimit, cpuLimit, savedLimits, onBattery, battPct,
          cores[6], temp, gpu, gpuTemp, ram, diskUsed, cleaned, netIn[], netOut[],
          restartSvc, restarting
vpc form: vpcName, vpcCidr, created[]        alarms: alarmFixed
```
Live data: `setInterval(2000)` jitters cores/temp/gpu/ram/net; a real build replaces this with hc-api polling or SSE. Keyboard: `Ctrl/Cmd+K` toggle palette, `Esc` closes all overlays.

## Data to wire (from hc-api, all fake today)
Host: homecloud-01, Ubuntu 24.04, uptime 12 d 4 h, CPU 22% 61 °C, RAM 3.1/7.4 GB (0.8 GB platform reserve), GPU 3% 46 °C VRAM 0.4/4 GB, disk 212/477 GB, battery 80% charging. Instances web-1 `i-0c44de` t.micro running · tools `i-19ab07` t.nano stopped · burst-1 `i-0aws9f` ap-south-1 spot $0.012/h. Service svc-web nginx:1.27-alpine 3/3. Buckets photos 1,284 objects 3.2/5 GB · backups 42 objects 18 GB. AWS budget $10, spent $3.42, forecast $6.10; stacks hc-guardrails, hc-network, hc-backup (CREATE_COMPLETE), hc-burst running.

## Assets
No raster assets. Icons: Lucide (names above). Fonts: Google Fonts Inter 400/500/600, JetBrains Mono 400/500.

## Files
- `HomeCloud Console.dc.html` — the clickable prototype (template + logic in one file; the `renderVals()` function holds all sample data, copy strings (`TIPS`, `PLACEHOLDERS`), the CIDR parser and the colour rules).

## Suggested build order
1. Tailwind theme from the token table (CSS vars on `:root` / `[data-theme=light]`), fonts, focus ring.
2. Primitives: StatusPill, RegionBadge, IdChip, ResourceMeter, Button variants, LearnPopover, Toast, ConfirmDialog, SlideOver, Skeleton, Sparkline/AreaChart, TimeRangePicker, CidrInput.
3. Shell: sidebar, top bar (3 breakpoints), command palette, mobile drawer + tabs, banners.
4. Overview (with loading/empty/error/warning), Hardware (live polling + controls), Alarms, placeholders.
5. Later batches: VPCs/Subnets/SGs/Instances → Services/Buckets/Logs → Metrics/Alarms/Audit/Templates → Hybrid AWS/Costs/Settings/Mobile.
