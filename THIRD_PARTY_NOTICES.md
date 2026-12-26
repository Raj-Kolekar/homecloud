# Third-party notices

HomeCloud's own code has no licence (all rights reserved; see the end of the README). It uses these third-party
components, each under its own licence. npm dependencies not listed here are MIT, ISC, BSD (including 0BSD) or Apache-2.0, except the fonts listed below. Build-time-only
tools also include MPL-2.0 (`lightningcss`), CC-BY-4.0 (`caniuse-lite`) and BlueOak-1.0.0 (`graceful-fs`); none of those ship in the images (see
`package-lock.json` and each package's `LICENSE`).

## Shipped inside HomeCloud's images

| Component | Where | Licence | Notes |
|---|---|---|---|
| [libheif](https://github.com/strukturag/libheif) via [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.7 | Console: `heic.worker` (HEIC photo decoding) | LGPL-3.0 | Loaded as its own file (dynamic linking); the unmodified source is at the links. You may replace it with your own build of libheif-js. |
| React, Vite, Tailwind CSS, Fastify, zod, lucide-react | Console, hc-api | MIT / ISC | |
| Node.js | hc-api, hc-netd, hc-updater images | MIT | |
| Inter and JetBrains Mono fonts (`@fontsource/inter`, `@fontsource/jetbrains-mono`) | Console | SIL OFL-1.1 | |
| iptables | hc-netd image (`apk add`) | GPL-2.0 | Unmodified Alpine package |
| Docker CLI + compose plugin | hc-updater image (`apk add`) | Apache-2.0 | Unmodified Alpine packages |
| BusyBox | base of the deploy bundle image (`deploy/bundle.Dockerfile`); Alpine base of every image | GPL-2.0 | Unmodified; source from busybox.net / Alpine |
| Alpine Linux base packages | every HomeCloud image (Node and nginx Alpine bases) | various open-source (mostly MIT / GPL) | Unmodified |
| nginx (unprivileged) 1.29.8 | base of the Console image (`apps/console/Dockerfile`) | BSD-2-Clause | Unmodified |

## Run as separate containers (pulled from their publishers, not modified)

| Component | Image | Licence |
|---|---|---|
| Ollama | `ollama/ollama:0.13.0` | MIT |
| BusyBox (reachability probes) | `busybox:1.37` | GPL-2.0 |
| Traefik | `traefik:v3.6.25` | MIT |
| Garage | `dxflrs/garage:v2.1.0` | AGPL-3.0 (run unmodified, as a separate service) |
| VictoriaMetrics, VictoriaLogs | `victoriametrics/*` | Apache-2.0 |
| Vector | `timberio/vector` | MPL-2.0 |
| local-kms | `nsmithuk/local-kms` | MIT |
| ElasticMQ | `softwaremill/elasticmq-native` | Apache-2.0 |
| ntfy | `binwiederhier/ntfy` | Apache-2.0 / GPL-2.0 (dual) |
| docker-socket-proxy | `tecnativa/docker-socket-proxy` | Apache-2.0 |

## Images you can launch from the catalog (pulled on your request, not shipped, not modified)

| Component | Image | Licence |
|---|---|---|
| nginx | `nginx:1.27-alpine` | BSD-2-Clause |
| whoami | `traefik/whoami:v1.10.3` | Apache-2.0 |
| Redis | `redis:7.4-alpine` | RSALv2 / SSPLv1 (source-available, not an open-source licence; fine for your own use, read it before offering Redis as a service) |
| Ubuntu | `ubuntu:24.04` | Various (mostly GPL and other free licences; see the image) |
| PostgreSQL | `postgres:17.6-alpine` | PostgreSQL Licence |

## AI models (downloaded on the owner's request, not shipped in the repo or images)

| Model | Licence | Notes |
|---|---|---|
| `qwen2.5:3b` (Alibaba Qwen) | Qwen licence for the 3B size (check the model card) | Fine for personal, non-commercial use; read the licence before any commercial use |
| `nomic-embed-text` (Nomic AI) | Apache-2.0 | |
