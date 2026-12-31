import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function isDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function parseTicket(name) {
  const match = /^(\d+)-(\d+)-([a-f0-9-]+)\.(choosing|ticket)$/u.exec(name);
  if (!match) return null;
  return {
    name,
    pid: Number(match[2]),
    number: Number(match[1]),
    choosing: match[4] === "choosing"
  };
}

async function activeTickets(directory) {
  const names = await readdir(directory);
  const tickets = [];
  for (const name of names) {
    const ticket = parseTicket(name);
    if (!ticket) continue;
    // Names are never reused. Only an exited owner's own ticket can be removed.
    if (isDead(ticket.pid)) {
      await rm(path.join(directory, name), { force: true });
    } else {
      tickets.push(ticket);
    }
  }
  return tickets;
}

function compareTickets(left, right) {
  if (left.number !== right.number) return left.number - right.number;
  return left.name < right.name ? -1 : (left.name > right.name ? 1 : 0);
}

// Lamport's bakery algorithm: publish intent before reading the maximum number,
// then wait for concurrent choosers and lower tickets. No shared lock is unlinked.
export async function withSettingsLock(settingsFile, operation, { timeoutMs = 5000 } = {}) {
  const directory = `${settingsFile}.lock`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const owner = `${process.pid}-${randomUUID()}`;
  const choosingPath = path.join(directory, `0-${owner}.choosing`);
  let ticketPath = null;
  let ticketName;
  await writeFile(choosingPath, "", { flag: "wx", mode: 0o600 });
  try {
    for (;;) {
      const tickets = await activeTickets(directory);
      if (ticketPath === null) {
        const maximum = tickets.reduce((max, ticket) => Math.max(max, ticket.number), 0);
        ticketName = `${maximum + 1}-${owner}.ticket`;
        const destination = path.join(directory, ticketName);
        await rename(choosingPath, destination);
        ticketPath = destination;
        continue;
      }
      if (!tickets.some((ticket) => ticket.choosing)) {
        const first = tickets.sort(compareTickets)[0];
        if (first?.name === ticketName) return await operation();
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the settings lock.");
      await delay(Math.min(20, deadline - Date.now()));
    }
  } finally {
    await rm(ticketPath ?? choosingPath, { force: true });
  }
}
