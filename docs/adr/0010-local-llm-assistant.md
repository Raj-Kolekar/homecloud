# ADR-0010: A local HomeCloud Assistant (RAG + read-only tools) on the laptop's GPU

- **Status:** Accepted
- **Date:** 2026-12-12
- **Phase:** 9 (owner request: an assistant that answers HomeCloud questions, "why this and why that and how it works",
  running on the GPU without stressing the CPU; fine-tuning later)

## Context
The laptop's GTX 1650 Ti (4 GB VRAM) is idle while the CPU runs HomeCloud. HomeCloud's decisions and design are
written down (README, ADRs, phase plans, task list), but nobody can ask them questions. The platform budget is tight:
WSL VM 4.5 GB, platform ≈ 1.2 GB, workloads 2.5 GB. The assistant must not touch secrets, must not change anything,
and must not let the CPU melt.

## Options considered
1. **Cloud LLM API** (Claude, Bedrock, OpenAI): best answers, but sends HomeCloud's docs and live state off the laptop,
   costs per question, needs a key, and doesn't use the idle GPU.
2. **Local LLM, fine-tuned on the docs**: weak at learning facts, hours to retrain when docs change, no sources.
3. **Local LLM + RAG over the docs + read-only tools** (Ollama on the GPU; embeddings in hc-api's SQLite).

## Decision
Option 3.
- **hc-ai** (new container, compose profile `ai`, opt-in): `ollama/ollama:0.13.0` with the NVIDIA GPU, no published
  port, only on `hc-platform`, models in the `hc-ai-models` volume. One request at a time, models unload after 10 min (30 min since 2026-12-12; see the updates at the end).
  Memory cap 1.8 GB (measured 1.27 GB with both models loaded; 3 GB since 2026-12-12, see the updates). With the profile on, the platform plus the 2.5 GB
  workload limit can exceed the 4.5 GB VM at peak, so lower `WORKLOAD_RAM_GIB` if you run big workloads and chat at once.
- **Models** (pulled from the Console with one click, ~2.3 GB): chat `qwen2.5:3b` (4-bit, ~1.9 GB, fits fully in VRAM,
  supports tool calling) and embeddings `nomic-embed-text` (~0.3 GB). The evaluation set decides if another model is better.
- **Knowledge**: README, `CLAUDE.md`, ADRs, phase plans and the task list are baked into the hc-api image, split by
  headings into ~1,500-character chunks, embedded once (re-embedded only when a chunk's text changes) and stored in a
  new `assistant_chunks` table (migration 9). Search is brute-force cosine similarity: a few hundred chunks, a
  millisecond; no vector database, no new service.
- **Answers**: top 5 chunks go into the prompt with numbered sources; the model must answer only from them and cite
  `[n]`. (Since 2026-12-16 the chat no longer shows or mentions sources; they are still tracked for the evaluation.) A **retrieval gate** in code decides the mode before the model runs (see the general-mode update below).
- **Tools (read-only)**: platform health, resource lists (instances, services, VPCs, subnets, buckets, volumes, alarms), host summary.
  They call hc-api's own GET routes in-process as the signed-in user (the stack engine's door, no new door). At most
  3 tool rounds per question (up to 3 calls each), then the model must answer without tools. Tools never return secret values.
- **Door**: `/v1/assistant/*` is a normal Console route (session + 2FA). Not open to API keys. Answers render as text.
- **Guards**: one question at a time (a second gets "busy"), 20 questions per 10 minutes per user, 1,000-character
  questions, 600-token answers, 90 s timeout, history limited to the last 6 messages. (Since 2026-12-16: 4,000-character
  questions, 700-token answers, history also capped at 3,000 characters; see the updates below.)

## Consequences
- Answers can be wrong (a 3B model); every answer shows its sources so they can be checked, and an evaluation set
  (`apps/hc-api/src/assistant/eval-questions.json`, run with `node src/cli.ts assistant-eval`) measures retrieval hits, refusals and key facts after every change.
- New migration (9): the updater asks before installing this version (ADR-0009).
- hc-ai is opt-in: hosts without an NVIDIA GPU just don't enable the `ai` profile; the Console shows "not set up".
- Fine-tuning (LoRA) is a later, optional step, done only if the evaluation shows a behaviour problem.
- Prompt injection: the knowledge base is trusted repo docs only (no user files or logs), tools can't change anything,
  and nothing secret reaches the prompt, so a tricked model has nothing to leak and nothing to break.

## Update 2026-12-12: a short general mode (owner request)
Questions below the gate are no longer refused. Greetings ("hello", "thanks", "who are you") and basic general
knowledge get a short answer from the model's own knowledge: a separate system prompt (at most three sentences, say so
when unsure, decline harmful requests and long essays), **no tools, no HomeCloud context**, 250 tokens. The Console
labels these answers "General knowledge · not from HomeCloud's docs" and shows no sources, so they're never mistaken for
sourced answers. HomeCloud questions are unchanged (docs, citations, tools). The gate now decides *which* mode answers,
not *whether* anything does.

## Update 2026-12-12: cold model loads
- Measured: loading qwen2.5:3b from cold takes **~42 s** on the laptop (1.8 GiB of weights from the WSL disk into a
  1.8 GiB container while the VM is short of RAM); warm, a load returns in 0.6 s. The model unloads after 10 idle minutes.
- The first question after a quiet spell used to hit the 90 s limit (load + search + answer) and showed "Stopped".
- Now: opening the chat (help chat or Assistant page) sends `POST /v1/assistant/warm`, which starts loading the model in
  the background (one load at a time). If a question arrives while the model is cold, the answer stream first sends a
  `loading` event ("Loading the model onto the GPU…") and waits up to 3 minutes for the load; the 90 s limit only
  counts the answer itself.
- Not chosen: keeping the model loaded all the time (it would hold ~1.4 GB of the 4.5 GB VM even when nobody asks).

## Update 2026-12-12: routing details, as built
- Questions about live state (a `LIVE` pattern: health, status, running, list, CPU, memory…) skip the gate and go to the
  docs + tools mode even when no doc matches well.
- Passages scoring below 0.4 are not used as sources, even inside the top 5.

## Update 2026-12-12 (Phase 10): hybrid search
- Found live: "What happens when an instance keeps crashing?" cited the wrong passages and answered vaguely. Meaning
  (embedding) search blurs exact terms; the rule "crash-loop limits (instances 5, services 10 per 5 min → failed)" is
  a keyword match.
- Now: BM25 keyword scores (in memory over ~180 passages, a small stemmer so crash/crashes/crashing match) and the
  embedding ranking are merged with **Reciprocal Rank Fusion** (k = 60). The docs-vs-general cut-off still uses the
  meaning score (it was measured), and a passage is cited if it's close in meaning *or* the strongest keyword match.
- Two crash-loop questions joined the evaluation set. No new table: the keyword index is rebuilt when the docs index loads.

## Update 2026-12-12 (later): hc-ai lost the GPU; watchdog, 3 GB cap, mapped loads
- Found live: sending a chat message made the Console say hc-agent had stopped. hc-agent kept running; the WSL VM was
  stalling. Root cause: **hc-ai had lost the GPU** while running (`nvidia-smi` inside it: "GPU access blocked by the
  operating system"; Ollama: "failed to initialize CUDA"), but Ollama still reported "100% GPU" and quietly ran the
  3B model **on the CPU** in a 1-CPU, 1.8 GB container. Answers took minutes, the weights (1.6 GB) sat in RAM, the VM
  swapped (1.35 GB, 131 s of full memory stalls), and hc-agent's 5 s pushes timed out. A restart of hc-ai gave the
  GPU back (warm answer: 2.5 s). WSL can cut a running container off the GPU when Windows resets or power-manages it.
- Now: hc-ai's healthcheck also runs `nvidia-smi -L`; hc-api checks hc-ai every minute and **restarts it when it's
  unhealthy**, at most once per 15 minutes (audited as RestartModelServer); while it's unhealthy the chat answers 503
  with a plain reason instead of crawling on the CPU.
- Load speed: with the GPU working, a cold load took ~2 minutes because the 1.9 GB model file couldn't stay cached in
  a 1.8 GB cap. Measured with a **3 GB cap: 33 s cold, 11 s warm**, no swap growth (the extra is reclaimable page cache;
  real use stays ~0.5 GB).
- Loads ask for `use_mmap: true` (measured with the GPU: 384 MB vs 623 MB of real memory, and faster). An earlier note
  here credited mapped loads with fixing the stalls; that was measured while the GPU was already lost, so it was wrong.
- Models stay loaded 30 minutes after the last question (was 10).

## Update 2026-12-13: Windows commit limit; warm both models
- Found live: the same symptom ("hc-agent stopped reporting", an answer that stopped) with the GPU working. hc-agent
  was running; its 5 s pushes timed out. Measured during a cold question: Windows had ~80–600 MB free and committed
  memory reached **25,871 of 25,972 MB**. With GPU sharing in WSL, the model's GPU memory (~2.4 GB) is charged to
  Windows on top of the 4.5 GB VM (`vmmemWSL` 6.8 → 7.3 GB), and browsers/IDE took the rest. Near the commit limit,
  Windows programs stall while the page file grows. hc-api inside WSL stayed fast (<1 s).
- Also found: opening the chat warmed only the chat model. The search model (nomic-embed-text) then loaded cold inside
  the question, outside the loading budget and without a loading notice: two cold loads in a row.
- Now: "loaded" means both models; the warm-up loads the search model first, then the chat model; the loading check
  runs before the search. Warm questions: ~4 s. The Console banner says "Hardware numbers are late" and names memory
  pressure as the usual cause instead of pointing at the agent task.
- The real headroom is outside HomeCloud: other Windows apps (two browsers, IDE) must leave ~3 GB for the VM + GPU.

## Update 2026-12-16: templates written by code, a user guide, no visible sources (owner feedback)
- Found live: asked for a HomeCloud stack template, the Assistant gave an AWS CloudFormation one, and after "I wanted
  HomeCloud" a template with AWS properties (`ImageId`, `SecurityGroupIds`) that failed the check. Causes:
  1. No document listed the `HC::` types, their properties, or the valid sizes and images.
  2. A follow-up was searched on its own, so "yes" went to the general mode, which has no docs and refuses to write code.
  3. The history sent to the model cut each message at 2,000 characters, so it was asked to fix a template it could only
     partly see; 600 answer tokens are too few for a whole template anyway.
  4. Nothing checked the template before showing it.
  5. Tables and lists over 1,500 characters without a blank line were cut off when the docs were indexed: 8 % of all text,
     38 % of `CLAUDE.md`.
- **Templates:** the model no longer writes YAML. For a template request (`templateRequests` in `stackwriter.ts`) it fills in
  a small JSON form (Ollama structured output, temperature 0): what to run, how many copies, what to store. Code keeps only
  what the request really mentions, builds the template, picks a VPC range nobody uses, and runs the Stacks page's own
  `checkTemplate` before sending it. The text around it is written by code too. Rejected: giving the model the reference
  and letting it write YAML with a check-and-retry loop. A 3B model at this speed needs a minute per try, with no guarantee.
- Limits of that: it can build what the form describes (apps, databases, cache, buckets, queues, parameters, secrets,
  flags, alarms). Anything more special is edited by hand, with `docs/guide/templates.md`.
- **Knowledge:** a user guide (`docs/guide/*.md`) and two runbooks joined the index. The guide is written for retrieval:
  every section stands alone, under 1,200 characters. A test fails if the template guide misses a type, property or
  attribute. Long tables are split at line breaks, so nothing is lost.
- **Follow-ups:** a message of up to 6 words is searched together with the question before it. History is capped at 3,000
  characters in total, newest first, so docs, history and answer fit the 4,096-token window.
- **Sources and times are no longer shown** (owner request), and the model is told not to write `[n]`. The `sources` event
  is still sent and the evaluation still measures retrieval. General-mode answers keep their label.
- **Formatting:** answers are shown as Markdown through a small parser to React elements. Still never HTML.
- **Cold loads:** measured 112 to 146 s with 350 to 500 MB of free Windows RAM. Raising hc-ai from 1 to 4 CPUs removed all
  throttling but not the wait, so the limit stays at 1; the bottleneck is Windows memory. The load budget is 5 minutes
  (was 3), because giving up just before the end threw the work away.
- **Follow-up, same day:** "can you give me a demo HC stck templeate" missed the template path (two typos) and the model copied
  an old, wrong template from the chat history. Now: the deciding words tolerate small typos; old templates are left out of the
  history; and if the model starts a whole template in any mode, it's stopped and HomeCloud writes one instead. A request
  that names nothing gets a small demo, and the suggested stack name is never one that exists (that would update it).

## Update 2026-12-16 (later): invented commands and pasted secrets (owner feedback)
- Found live: for "'aws' is not recognized" the Assistant gave Linux install steps and `hc` commands that don't exist
  (`hc host summary`, `hc platform status`). The guide said to use the aws CLI but never how to install it, so the model
  filled the gap from memory. It also repeated the secret key that was in the pasted terminal.
- Now (`answers.ts`): every `hc` command in an answer is checked against the CLI's real list (a test compares the list with the
  CLI's help). Wrong ones are taken out of code blocks and named in a note. Code blocks appear once they're complete.
- Secrets in a question are replaced before the model, the search or the audit log sees them, and the answer says to replace
  the key. The text stays visible in the browser tab that sent it, until New chat or the tab is closed.
- The guide and the bucket's Access keys tab now say how to install the AWS CLI. Only `hc` is checked: wrong `aws`, `docker` or
  PowerShell commands can still appear.

## Update 2026-12-17: a stopped hc-ai is noticed, and Clean up leaves containers alone
- Found live: hc-ai was gone. At 07:29 the watchdog restarted it after the GPU dropped out. hc-api stopped waiting after 30 s, which
  cut Docker off between "stop" and "start", so hc-ai stayed stopped, also through the reboot at 07:36. The watchdog only looked for
  "unhealthy". At 10:42 **Clean up** on the Hardware page deleted the stopped container and then its 5 GB image. The models survived:
  they're in the `hc-ai-models` volume.
- Now: a restart gets 3 minutes. The watchdog also starts a *stopped* hc-ai, but only when its own restart failed or within 10
  minutes after hc-api starts (a reboot), still at most 3 times a day. hc-ai stopped by the owner later on is left alone.
- Clean up removes unused images and build cache only, never containers.
- Restarting something whose container is gone says so, with the command that makes it again.

## Update 2026-12-17 (afternoon): busy is not down
- Found live: the Console said "isn't running" while hc-ai was loading the model. The status check took 5,016 ms against its 5 s limit
  (Windows had ~200 MB of RAM free). The owner restarted hc-ai, which threw the loading away. Docker's own health check had timed
  out too; a few in a row would have made the watchdog restart it in the middle of loading.
- Now: when hc-ai doesn't answer, hc-api asks Docker whether it runs. Running = "loading", questions can be asked and wait for it.
  Stopped or missing = "isn't running", with what to do. The watchdog never restarts while a model loads, and the health check
  gets 30 s and 4 tries (was 10 s and 3).
