// Assistant on the throwaway stack (fake Ollama: word-count embeddings, scripted answers, a cold load takes 4 s).
// Covers: setup, formatted answers, the "loading the model" notice, general mode, the help chat on every page
// (page context, warm-up, maximize), and that closing the chat mid-answer doesn't leave the Assistant busy.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect, open } from './helpers.ts';

// The first test on a fresh stack also does the one-time setup (download + read ~180 passages): give it room.
test.describe.configure({ timeout: 120_000 });

const OLLAMA = () => readFileSync(process.env.E2E_OLLAMA_FILE ?? join(tmpdir(), 'homecloud-e2e-ollama.txt'), 'utf8').trim();
/** Ollama unloads the model after 10 idle minutes; this does it now. */
const unload = async () => { await fetch(`${OLLAMA()}/__unload`, { method: 'POST' }); };
const main = (page: Page) => page.getByRole('main');

/** The Assistant page, set up (downloads the fake models and reads the docs the first time). */
async function ready(page: Page) {
  await open(page, 'assistant');
  const download = main(page).getByRole('button', { name: /Download models|Read the docs/ });
  const isReady = main(page).getByText('ready', { exact: true });
  await expect(download.or(isReady)).toBeVisible(); // wait for the status before deciding
  if (await download.isVisible()) await download.click();
  await expect(isReady).toBeVisible({ timeout: 40_000 });
}

test('assistant: formatted answers, says when the model is loading, general mode, new chat', async ({ page, api }) => {
  await ready(page);
  await page.waitForTimeout(500);
  await unload(); // cold, like the first question after a quiet spell
  const box = main(page).getByRole('textbox');
  await box.fill('Why does HomeCloud run inside WSL2 with Docker Engine?');
  await box.press('Enter');
  await expect(main(page).getByText(/Loading the model onto the GPU/)).toBeVisible();
  await expect(main(page).getByText(/From the docs: this is/)).toBeVisible({ timeout: 15_000 });
  await expect(main(page).locator('strong', { hasText: 'how HomeCloud does it' })).toBeVisible(); // formatted, not **stars**
  await expect(main(page).getByText(/match \d+%|\[1\]/)).toHaveCount(0); // no source list (owner request)
  await expect(main(page).getByText(/Stopped/)).toHaveCount(0);

  // Warm now: no loading notice. A question the docs don't cover is answered in general mode, marked as such.
  await box.fill('zorblax quindle frampton?'); // no shared words with any doc (the fake search counts words)
  await box.press('Enter');
  await expect(main(page).getByText(/General knowledge/)).toBeVisible({ timeout: 10_000 });
  await expect(main(page).getByText(/Loading the model onto the GPU/)).toHaveCount(0);

  await main(page).getByRole('button', { name: 'New chat' }).click();
  await expect(main(page).getByText(/From the docs: this is/)).toHaveCount(0);
  expect(api.errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});

test('help chat: on any page, knows the page, warms the model, opens the full Assistant', async ({ page }) => {
  await ready(page); // makes sure the Assistant is set up
  await open(page, 'buckets');
  await page.reload(); // a fresh page: the warm-up is sent at most once a minute per page
  await expect(page.getByRole('main')).toBeVisible();
  await unload();
  const warm = page.waitForRequest((r) => r.url().endsWith('/api/v1/assistant/warm') && r.method() === 'POST');
  await page.getByRole('button', { name: 'Ask HomeCloud' }).click();
  const chat = page.getByRole('dialog', { name: 'HomeCloud help chat' });
  await expect(chat.getByText(/About Buckets/)).toBeVisible();
  await warm; // opening the chat starts loading the model
  const box = chat.getByRole('textbox');
  await box.fill('What does this page do?');
  await box.press('Enter');
  await expect(chat.getByText(/this is how HomeCloud does it/)).toBeVisible({ timeout: 15_000 });

  await chat.getByRole('button', { name: 'Open the full Assistant' }).click();
  await expect(page).toHaveURL(/#\/assistant/);
  await expect(main(page).getByText('What does this page do?')).toBeVisible(); // same conversation
  await main(page).getByRole('button', { name: 'New chat' }).click();
});

test('help chat: closing it mid-answer stops the answer, and the next question works', async ({ page }) => {
  await ready(page);
  await main(page).getByRole('button', { name: 'New chat' }).click({ timeout: 2000 }).catch(() => {}); // only if a chat is open
  await open(page, 'vpcs');
  await page.getByRole('button', { name: 'Ask HomeCloud' }).click();
  await unload(); // after the warm-up started: the answer has to wait ~4 s for the model
  const chat = page.getByRole('dialog', { name: 'HomeCloud help chat' });
  await chat.getByRole('textbox').fill('Why does HomeCloud use Traefik for load balancing?');
  await chat.getByRole('textbox').press('Enter');
  await expect(chat.getByText(/Loading the model onto the GPU|Searching the docs|Thinking/)).toBeVisible();
  await page.getByRole('button', { name: 'Close help chat' }).click();

  // Before the fix the server stayed busy (409) until its 90 s timer ran out.
  await page.getByRole('button', { name: 'Ask HomeCloud' }).click();
  await chat.getByRole('textbox').fill('Why does HomeCloud keep Windows 11 Home?');
  await chat.getByRole('textbox').press('Enter');
  await expect(chat.getByText(/this is how HomeCloud does it/).last()).toBeVisible({ timeout: 15_000 });
  await expect(chat.getByText(/answering another question/)).toHaveCount(0);
  await chat.getByRole('button', { name: 'New chat' }).click();
});
