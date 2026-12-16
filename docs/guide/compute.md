# Compute: instances, services, images and DNS names

## Instance or service: which one do I need?
HomeCloud runs containers in two ways:

- An **instance** (AWS: EC2) is one container that you start, stop and size. Use it for a database, a tool box or a single
  app. It can have a volume. It can't be opened in a browser from outside its VPC.
- A **service** (AWS: ECS service with a load balancer) keeps 1 to 10 identical copies running. Broken copies are replaced,
  updates roll out one copy at a time, and in a public subnet you can open it in the browser. It can't have volumes, so
  copies must not keep data on their own disk.

For a website or API choose a service. For PostgreSQL or Redis choose an instance.

## Launch an instance
In the HomeCloud Console open **Instances → Launch instance**:

1. **Name:** also its DNS name, `<name>.home.internal`.
2. **Image:** pick one from the catalog, or tick "Use another image" and type `name:tag` with an exact version.
3. **Size:** how much CPU and RAM it gets.
4. **Environment variables** (optional): plain text, `ssm:/path` or `secret:name`.
5. **Subnet:** you need a VPC with a subnet first. Private is the usual choice.
6. **Volume** (optional): a disk whose data outlives the instance, and the folder where it appears, such as `/data`.

Press **Launch**. The image is downloaded on first use, so the first start can take a few minutes. The page then shows
the private IP, events and the last 200 log lines.

## Stop, start, reboot or terminate an instance
On a HomeCloud instance's page:

- **Stop:** the container stops and its files stay. A stopped instance doesn't count toward the workload limit.
- **Start:** runs the same container again. It also clears the crash limit of a failed instance.
- **Reboot:** restarts the container. Only a running instance can be rebooted.
- **Terminate:** removes the container for good. Files written inside it are lost; attached volumes and their data are
  kept. You type the name to confirm. A terminated instance stays in the list for one hour.

Name, image, size and environment variables can't be changed after launch. Terminate the instance and launch a new one
with the new values (keep its data on a volume).

## Instance sizes
HomeCloud sizes for instances and for each copy of a service (AWS: instance types):

| Size | CPU | RAM | Good for |
|---|---|---|---|
| `t.nano` | 0.25 | 128 MB | tiny tools, demo pages |
| `t.micro` | 0.5 | 256 MB | small web apps |
| `t.small` | 1 | 512 MB | APIs, caches, small databases |
| `t.medium` | 2 | 1 GB | heavier apps |
| `g.small` | 2 + GPU | 1.5 GB | AI models and video on the GTX 1650 Ti |

The RAM is a hard limit without swap: an app that needs more is killed (exit code 137). At most 3 workloads can use the
GPU at the same time.

## Workload limit: how many instances can I run?
All HomeCloud instances and service copies that should be running share one workload limit (AWS: service quotas). The
default is 2.5 GB of RAM and 100 % of the CPU threads. A launch that doesn't fit is refused, for example: "Not enough
memory: this needs 1 GB, but only 512 MB of your 2.5 GB workload limit is free."

With 2.5 GB you can run about 10 `t.micro` or 20 `t.nano` (if the CPU part also fits).

To make room, stop or terminate something, pick a smaller size, or raise the limit on the **Hardware** page under
**Workload limits**: from 1 GB up to the WSL2 memory minus 0.6 GB (about 3.8 GB), and from 20 to 100 % CPU.

## Image catalog: ready images
The HomeCloud **Images** page (AWS: AMIs) has these images, pinned to exact versions:

| Image | What it is | Port | Suggested smallest size |
|---|---|---|---|
| `nginx:1.27-alpine` | web server | 80 | `t.nano` |
| `traefik/whoami:v1.10.3` | demo page that shows its own name and IP | 80 | `t.nano` |
| `redis:7.4-alpine` | cache | 6379 | `t.micro` |
| `busybox:1.37` | tiny Linux tool box | none | `t.nano` |
| `ubuntu:24.04` | plain Ubuntu | none | `t.nano` |
| `postgres:17.6-alpine` | PostgreSQL database | 5432 | `t.small` |
| `ollama/ollama:0.13.0` | AI models on the GPU | 11434 | `g.small` |
| `ubuntu:24.04#gpu` | Ubuntu with the GPU, to test it | none | `g.small` |

## Use my own image or another one from Docker Hub
In HomeCloud tick **Use another image** when you launch an instance or create a service, and type the image with an exact
tag, for example `httpd:2.4-alpine` or `ghcr.io/me/app:1.2.0`. An image without a tag, or with `latest`, is refused, so it
can't change under you.

The Console has no port field for these images. An instance works without it: other machines in the VPC just connect to
the port your app uses. A **service** needs the port, or it is "Internal only" and you can't open it in the browser.
Create such a service from a template and set `Port`:

```yaml
Type: HC::ECS::Service
Properties: { Name: my-app, Image: httpd:2.4-alpine, Size: t.micro, SubnetId: !Ref Public, Port: 80 }
```

## Run a PostgreSQL database
In HomeCloud:

1. **Secrets → Create secret**, name `db-password`, "Generate a password".
2. **Volumes → Create volume**, for example `pgdata` with 1 GB.
3. **Instances → Launch instance**, image PostgreSQL 17, size `t.small` or bigger, in a private or data subnet.
4. Keep the variable `POSTGRES_PASSWORD` = `secret:db-password` and add `PGDATA` = `/var/lib/postgresql/data/pgdata`.
5. Choose the volume and the folder `/var/lib/postgresql/data`.

Apps in the same subnet connect to `<name>.home.internal:5432`, user `postgres`. From another subnet use the private IP.
Attach a security group to the subnet so only your app's subnet can reach port 5432. The file
`templates/interview-demo.yaml` builds all of this as a stack.

## Create a service behind the load balancer
In HomeCloud open **Services → Create service** (AWS: ECS service plus an application load balancer):

1. Name it. The name becomes its address: `/svc/<name>/`.
2. Pick the image, the size of each copy, and 1 to 10 copies.
3. Choose a **public** subnet if you want to open it in the browser.
4. Set the **health check path** (default `/`). The load balancer asks it every 3 seconds; a copy that fails for 30 seconds
   is replaced. Only services in a public subnet are checked; others count as healthy while they run.
5. Add environment variables if needed.

The service is ready when its state is **steady**. Try it with `traefik/whoami:v1.10.3`, `t.nano` and 3 copies: reload the
page and a different copy answers each time.

## Open a service in the browser
A HomeCloud service in a **public** subnet, with an image that has a port, is served by the load balancer:

- on the laptop: `http://127.0.0.1:8088/svc/<name>/`
- on your phone or another device on Tailscale: `https://<laptop>.<tailnet>.ts.net:8443/svc/<name>/`

The service's page has an **Open** button with the right address. If it says "Internal only", the service is not in a
public subnet or its image has no port. If other devices can't open port 8443, run this once on Windows:

```powershell
tailscale serve --bg --https=8443 http://127.0.0.1:8088
```

The load balancer removes `/svc/<name>` before it passes the request on, so your app sees `/`. An app that links to
absolute paths such as `/style.css` breaks behind it; use relative links. Instances have no public address.

## Scale a service up or down
On a HomeCloud service's page, tab **Copies**, move the slider (0 to 10) and press **Scale**. New copies must fit the
workload limit. Scaling to 0 stops the service but keeps its settings. Creating a service needs at least 1 copy.

Scaling to 0 and back up is also how you make all copies read new values of their parameters and secrets.

If an Auto Scaling group manages the service, it moves the number back between its minimum and maximum. Pause or change
the group first.

## Update a service to a new version and roll back
On a HomeCloud service's page open **Deploy & roll back**, choose another image or size, and press **Deploy revision**.
HomeCloud starts one new copy, waits until it is healthy, takes one old copy out of the load balancer, and repeats. The
service keeps answering. If there is no room for an extra copy, it stops an old one first.

**Roll back** deploys the previous version again in the same careful way.

The Console can't change the environment variables of an existing service. Change them in the template if a stack made the
service, or delete the service and create it again.

## Crash limits: what happens when an instance or service keeps crashing
HomeCloud restarts things that stop by themselves, but not forever:

- **Instance:** restarted up to **5 times in 5 minutes**. Then it becomes **failed**: "Keeps stopping (exit code 1, 5
  restarts in 5 minutes). Check its logs, then press Start to try again."
- **Service:** copies are replaced up to **10 times in 5 minutes**. Then the service becomes **failed**: "Copies keep
  failing (10 replacements in 5 minutes). Check a copy's logs, then press Retry."

Open the **Logs** tab first to see why it stops. Exit code 137 usually means it ran out of memory: use a bigger size.
After **Start** or **Retry** the counting begins again. A crash is normally noticed within 12 seconds.

## Auto Scaling groups: scale a service on CPU
A HomeCloud Auto Scaling group changes the number of copies of one service to keep their average CPU near a target (AWS:
ECS Service Auto Scaling, target tracking). Open **Auto Scaling groups**, create a group, pick the service, the minimum
(0 or more) and maximum (up to 10) copies, and a CPU target from 20 to 90 %.

- It decides every 30 seconds, from the average of the last 4 readings.
- It adds copies when CPU is over the target, at least 60 seconds after the last change.
- It removes one copy at a time when CPU is under 70 % of the target, at least 5 minutes after the last change.
- If new copies don't fit the workload limit, it waits 5 minutes before it tries again.

Each service can have one group. **Pause** keeps the copies as they are. Instances can't auto scale.

## DNS names: how instances and services find each other
Every HomeCloud instance and service gets a name in the private zone `home.internal`: `<name>.home.internal`, or just
`<name>`. For a service the name returns its copies in turn.

A name answers only **inside the subnet of its target**, because each subnet has its own Docker DNS. From another subnet
of the same VPC, use the private IP from the instance's page. The laptop and your phone can't use these names; open
services through the load balancer instead.

The **DNS** page lists all names. An instance and a service can't have the same name.

## Add a DNS record (Alias, CNAME or A)
In HomeCloud open **DNS → Create record** (AWS: a Route 53 private hosted zone). `home.internal` is added to the name for you.

- **Alias:** another name for an instance or service. It follows the target when its address or copies change.
- **CNAME:** another name for an existing `home.internal` name.
- **A:** a name for 1 to 4 fixed IPv4 addresses, for example a printer on your home network. You choose one VPC or all.

Alias and CNAME records work in running containers within seconds, inside the target's subnet. **A** records reach only
containers that are created afterwards. TXT and MX records aren't supported. A record that a CNAME points at can't be
deleted first.

## Open a shell in an instance
The HomeCloud Console has no web terminal. On the laptop, open WSL and use Docker. The container's name is `hc-` plus the
instance id from its page:

```bash
docker exec -it hc-<instance-id> sh
```

An instance id looks like `i-0c44de19`, so the container is `hc-i-0c44de19`. For a copy of a service it is
`hc-<service-id>-<copy>`, with the copy's name from the **Copies** tab. To test the network from inside a subnet, launch the
`busybox:1.37` image there: it has `wget` and `nc` and keeps running.
Changes you make in a shell are lost when the instance is terminated or a copy is replaced.

## Use the GPU in an instance
HomeCloud can give the laptop's NVIDIA GTX 1650 Ti (4 GB) to containers. Pick the size `g.small` and an image such as
Ollama, or the "GPU check (Ubuntu)" image and run `nvidia-smi` in it. At most 3 workloads share the card.

If the Console says the GPU isn't set up for containers, run this once in WSL:

```bash
cd ~/homecloud/ansible && ansible-playbook site.yml -K --tags gpu
```

For Ollama, put a volume at `/root/.ollama` so downloaded models are kept. Its API is on port 11434. HomeCloud's own
Assistant uses the same GPU, so a big model next to it may not fit.
