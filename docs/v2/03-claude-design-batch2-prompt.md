# Claude Design prompt: HomeCloud Console, Batch 2 (Networks)

Optional. Phase 2 can be built with the Batch 1 components alone; use this if you want Claude Design to lay out the
network pages first. Paste the box into the **same Claude Design project as Batch 1**. All data in it is fake.

````text
Continue the HomeCloud Console design (Batch 1 is done: design system, shell, Overview, Hardware).

IMPORTANT: use palette v2, not the Batch 1 colours. The owner disliked neon green as the action colour.
- Dark: bg #0b0f17, surface #111723, surface2 #161e2c, surface3 #1d2738, border #212b3b, border2 #2e3a4f,
  text #e8edf5, muted #9ba7b9, faint #75839a, primary (buttons) #4f6bed, accent (links/selection/charts) #8ea2ff.
- Light: bg #f3f5f9, surface #ffffff (cards with soft shadow), border #e2e7ef, text #0f172a, primary #3550d6.
- Status colours only for status: green #34d399 OK, amber #fbbf24 warning, red #f87171 error.
  Region badges: home-1 green, ap-south-1 orange. Cards radius 12, icon tiles (tinted square + Lucide icon).

## Batch 2 screens: Networks (AWS: VPC, Subnets, Security groups, Reachability Analyzer)
The user is learning networking, so every screen explains its words with short ⓘ popovers and plain helper text.

1. VPCs list: table (name, ID chip vpc-7f3a91, CIDR mono, subnets count, state pill Available / Drifted / Deleting,
   region badge, tags). Empty state: "Create your first VPC", with a 3-line explainer of what a VPC is.
2. Create VPC slide-over: name; CidrInput with presets 10.10.0.0/16, 10.30.0.0/16; live helper
   ("65,536 addresses · no overlap ✓" / "overlaps home-vpc (10.10.0.0/16) ✗" / "did you mean 10.10.0.0/16?");
   a mini picture showing where this block sits among reserved ranges (home Wi-Fi 192.168.1.0/24, Tailscale
   100.64.0.0/10, Docker 172.17-19.x, AWS 10.20.0.0/16).
3. VPC detail: header (name, ID, CIDR), tabs Subnets · Security groups · Reachability · Events · Tags.
   Signature element: a CIDR MAP, a horizontal bar for the /16 with each subnet drawn as a coloured segment
   (public blue, private amber, data purple) and free space as hatched gaps; hover shows range, usable count, gateway.
4. Create subnet: pick type with three cards (Public: in and out via the load balancer; Private: out only;
   Data: no internet at all), CIDR suggestion "next free /24", live validation (inside the VPC, aligned, no overlap).
5. Subnet detail: CIDR, gateway (.1), usable addresses (e.g. 253), type, Docker network name hc-subnet-2b81c0,
   attached resources (empty until Phase 3), drift status with "Repair now".
6. Security groups: list per VPC; detail with an Inbound rules table (protocol, ports, source CIDR or another SG,
   description) + Outbound; add-rule row with presets (PostgreSQL 5432, HTTP 80, HTTPS 443, All traffic);
   "Who can reach this?" mini diagram.
7. Reachability panel: choose From (subnet) → To (Internet / another subnet / SG + port), Run; result as a
   path diagram with ✓/✗ per hop and a plain reason ("blocked: data subnets have no route out of the VPC").
8. Drifted state: amber banner on a subnet whose Docker network changed outside HomeCloud, with "Repair".

Sample data: home-vpc vpc-7f3a91 10.10.0.0/16; subnets public subnet-2b81c0 10.10.1.0/24, private subnet-5d02aa
10.10.2.0/24, data subnet-9c71e4 10.10.3.0/24; security group db-sg sg-41b0f3: inbound TCP 5432 from 10.10.2.0/24.

Deliverables: desktop 1440 screens for 1–8 in dark and light, phone views for VPC list and subnet detail,
the CidrMap and RuleRow components, and hand-off notes as before.
````
