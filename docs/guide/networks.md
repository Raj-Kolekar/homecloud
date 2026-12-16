# Networks: VPCs, subnets and security groups

## Create a VPC
A VPC is your own private network in HomeCloud, as in AWS. Open **VPCs → Create VPC**, type a name and an address block
(CIDR), for example `home-vpc` and `10.10.0.0/16`.

Rules for the block:

- size `/16` (65,536 addresses) to `/24` (256);
- private addresses only: inside `10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16`;
- no overlap with another VPC or a reserved range: `127.0.0.0/8`, `172.17.0.0/16`, `172.18.0.0/15` (HomeCloud's own
  containers), `100.64.0.0/10` (Tailscale), `10.20.0.0/16` (the AWS VPC) and your home Wi-Fi (`192.168.1.0/24` by default).

Names have 2 to 31 characters: lowercase letters, digits and dashes, starting with a letter. A new VPC is empty: create
its subnets next. VPCs can't reach each other.

## Create a subnet: public, private or data
A HomeCloud subnet is a slice of a VPC; instances and services live in one. Open the VPC, then **Subnets → Create subnet**.

| Type | Out to the internet | In from outside the VPC |
|---|---|---|
| **Public** | yes | only through the load balancer, for services |
| **Private** | yes | nothing |
| **Data** | no | nothing |

Use public for web services you open in a browser, private for apps and workers, data for databases.

The block must be inside the VPC, from `/16` to `/28`, and must not overlap another subnet. `/24` is the usual size: 256
addresses, 253 usable (HomeCloud keeps the first address, the gateway `.1` and the last). The type can't be changed
later: delete the subnet and make a new one.

## Security groups: allow or block traffic
A HomeCloud security group is a list of rules for who may open new connections, like in AWS. Two differences matter:
it is attached to **subnets** (not to single instances), and it has only inbound rules.

- A subnet with **no** security group accepts connections from the whole VPC.
- A subnet **with** a security group accepts only what its rules allow. No rules means nothing new comes in.
- Replies to allowed connections always pass.
- Traffic between machines in the same subnet is never filtered. The load balancer joins public subnets, so it isn't
  filtered either.

Open the VPC, then **Security groups → Create security group**, add rules, and attach it to one or more subnets in the
same VPC. A change is active in well under a second.

## Add a security group rule, for example for a database
In HomeCloud open the VPC, then **Security groups**, and fill in the rule row of the group:

- **Protocol:** TCP, UDP, ICMP or all.
- **Port or range:** `5432`, or `8000-8100`. There are buttons for PostgreSQL 5432, HTTP 80, HTTPS 443 and all traffic.
- **Source:** an address block such as `10.10.2.0/24`, or another security group in the same VPC (which means the subnets
  that group is attached to).

Example, a database only the app subnet may use: make the group `db-sg`, add TCP `5432` from the private subnet's block,
and attach `db-sg` to the data subnet. Then test it with the Reachability check. You can't delete a group that another
group uses as a source: remove that rule first.

## Check if one subnet can reach another (Reachability)
HomeCloud's reachability check works like the AWS Reachability Analyzer, but with a real connection. Open the VPC, then
**Reachability**. Pick a source subnet, then the internet or another subnet and a port, and press **Run check**. HomeCloud
starts two tiny test containers and tries to connect, so the answer shows what the firewall really does.

Typical answers:

- "Blocked: data subnets have no route out of the VPC (by design)."
- "Blocked: different VPCs are isolated from each other."
- "Blocked by the security group(s) on data: no rule allows 10.10.1.0/24 on port 5432."

Checks run one at a time, and at most three wait in line. It tests the network path, not your app: a "reachable" port can
still have no app listening on it.

## VPC endpoints: use secrets, parameters and queues from inside a VPC
Turn on **VPC endpoints** on a HomeCloud VPC's page to let its instances and services use HomeCloud's own services
without internet and without keys. It is like AWS interface endpoints plus an instance role. These names then answer in
every subnet of the VPC, also in data subnets:

- `http://ssm.home.internal` and `http://secretsmanager.home.internal` (read only)
- `http://sqs.home.internal` (queues) and `http://sns.home.internal` (publish)
- `http://appconfig.home.internal` (feature flags and settings)

Example from a container in the VPC:

```bash
wget -qO- --header 'X-Amz-Target: AmazonSSM.GetParameter' --header 'Content-Type: application/x-amz-json-1.1' --post-data '{"Name":"/web/greeting"}' http://ssm.home.internal/
```

You don't need endpoints for `ssm:` and `secret:` environment variables: HomeCloud fills those in itself.

## Subnet state: pending, available, drifted, failed
Each HomeCloud subnet is a real Docker network, and HomeCloud keeps checking it every 5 seconds.

- **pending:** the network is being made.
- **available:** ready to use.
- **drifted:** someone changed or deleted the Docker network outside HomeCloud. HomeCloud repairs it by itself. It can't
  repair it while containers are attached: stop them, then press **Repair**.
- **failed:** Docker refused the network, often because another network already uses the addresses. HomeCloud tries again
  after 30 seconds, then less often, up to every 15 minutes.
- **deleting:** being removed, or waiting for containers that still use it.

The **Firewall** tab of a VPC shows whether the rules in force match the rules you made.

## Delete a VPC or a subnet
HomeCloud deletes networks only when they are empty, so do it in this order:

1. Terminate the instances and delete the services in the subnet. Otherwise you get "Can't delete subnet private yet. It
   still has instance web-1. Terminate or delete it first."
2. Delete the subnets and the security groups of the VPC.
3. Delete the VPC. If something is left you get "Delete its 1 subnet(s) and 0 security group(s) first."

If the VPC came from a template, delete the stack instead (Templates page). It removes everything it made in the right
order.
