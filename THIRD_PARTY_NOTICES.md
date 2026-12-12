# Third-party notices

HomeCloud's own code has no licence (all rights reserved; see the end of the README). It uses these third-party
components, each under its own licence. npm dependencies not listed here are MIT, ISC, BSD or Apache-2.0 (see
`package-lock.json` and each package's `LICENSE`).

## Shipped inside HomeCloud's images

| Component | Where | Licence | Notes |
|---|---|---|---|
| [libheif](https://github.com/strukturag/libheif) via [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.7 | Console: `heic.worker` (HEIC photo decoding) | LGPL-3.0 | Loaded as its own file (dynamic linking); the unmodified source is at the links. You may replace it with your own build of libheif-js. |
| React, Vite, Tailwind CSS, Fastify, zod, lucide-react | Console, hc-api | MIT / ISC | |
| Node.js | hc-api, hc-netd, hc-updater images | MIT | |

## Run as separate containers (pulled from their publishers, not modified)

| Component | Image | Licence |
|---|---|---|
| Ollama | `ollama/ollama:0.13.0` | MIT |
| Traefik | `traefik:v3.6.25` | MIT |
| Garage | `dxflrs/garage:v2.1.0` | AGPL-3.0 (run unmodified, as a separate service) |
| VictoriaMetrics, VictoriaLogs | `victoriametrics/*` | Apache-2.0 |
| Vector | `timberio/vector` | MPL-2.0 |
| local-kms | `nsmithuk/local-kms` | MIT |
| ElasticMQ | `softwaremill/elasticmq-native` | Apache-2.0 |
| ntfy | `binwiederhier/ntfy` | Apache-2.0 / GPL-2.0 (dual) |
| docker-socket-proxy | `tecnativa/docker-socket-proxy` | Apache-2.0 |
| nginx (unprivileged) | `nginxinc/nginx-unprivileged` | BSD-2-Clause |

## AI models (downloaded on the owner's request, not shipped in the repo or images)

| Model | Licence | Notes |
|---|---|---|
| `qwen2.5:3b` (Alibaba Qwen) | Qwen licence for the 3B size (check the model card) | Fine for personal, non-commercial use; read the licence before any commercial use |
| `nomic-embed-text` (Nomic AI) | Apache-2.0 | |
