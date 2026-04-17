#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const trackerPath = path.join(rootDir, "tracker", "client-tracker.json");

const args = parseArgs(process.argv.slice(2));

async function main() {
  if (!args.leadId || !args.status) {
    throw new Error(
      "Usage: node income-engine/scripts/update-status.mjs --lead <leadId> --status <new|contacted|replied|negotiating|won|lost> [--note text] [--next-step text] [--channel text] [--target text]",
    );
  }

  const tracker = JSON.parse(await fs.readFile(trackerPath, "utf8"));
  const item = tracker.items.find((entry) => entry.leadId === args.leadId);

  if (!item) {
    throw new Error(`Lead not found: ${args.leadId}`);
  }

  const now = new Date().toISOString();
  item.status = args.status;
  item.statusUpdatedAt = now;

  if (args.nextStep) {
    item.nextStep = args.nextStep;
  }
  if (args.channel) {
    item.contactChannel = args.channel;
  }
  if (args.target) {
    item.contactTarget = args.target;
  }
  if (args.note) {
    item.notes.push({
      at: now,
      text: args.note,
    });
  }

  tracker.generatedAt = now;
  tracker.summary = summarize(tracker.items);

  await fs.writeFile(trackerPath, `${JSON.stringify(tracker, null, 2)}\n`, "utf8");

  console.log(
    JSON.stringify(
      {
        leadId: item.leadId,
        title: item.title,
        company: item.company,
        status: item.status,
        nextStep: item.nextStep,
        contactChannel: item.contactChannel,
        contactTarget: item.contactTarget,
        notes: item.notes.slice(-3),
      },
      null,
      2,
    ),
  );
}

function parseArgs(argv) {
  const parsed = {
    leadId: null,
    status: null,
    note: null,
    nextStep: null,
    channel: null,
    target: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lead" && argv[i + 1]) {
      parsed.leadId = argv[++i];
      continue;
    }
    if (arg === "--status" && argv[i + 1]) {
      parsed.status = argv[++i];
      continue;
    }
    if (arg === "--note" && argv[i + 1]) {
      parsed.note = argv[++i];
      continue;
    }
    if (arg === "--next-step" && argv[i + 1]) {
      parsed.nextStep = argv[++i];
      continue;
    }
    if (arg === "--channel" && argv[i + 1]) {
      parsed.channel = argv[++i];
      continue;
    }
    if (arg === "--target" && argv[i + 1]) {
      parsed.target = argv[++i];
    }
  }

  return parsed;
}

function summarize(items) {
  const counts = {
    total: items.length,
    hot: 0,
    warm: 0,
    watch: 0,
    new: 0,
    contacted: 0,
    replied: 0,
    negotiating: 0,
    won: 0,
    lost: 0,
  };

  for (const item of items) {
    if (item.priority in counts) {
      counts[item.priority] += 1;
    }
    if (item.status in counts) {
      counts[item.status] += 1;
    }
  }

  return counts;
}

await main();
