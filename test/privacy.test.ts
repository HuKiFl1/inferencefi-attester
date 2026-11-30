import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { testKey } from "./helpers.js";

const repo = new URL("..", import.meta.url).pathname;
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: repo, encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !f.startsWith("node_modules/") && f !== "package-lock.json");

describe("repository hygiene", () => {
  const text = files.map((f) => [f, readFileSync(`${repo}${f}`, "utf8")] as const);

  it("contains no test key material (keys are derived at runtime from public labels)", () => {
    const keys = [1, 2, 3, 4].map((i) => testKey(i).slice(2));
    for (const [f, t] of text) for (const k of keys) expect(t.toLowerCase().includes(k), f).toBe(false);
  });

  it("contains no PEM keys, mnemonics or assigned private keys", () => {
    for (const [f, t] of text) {
      expect(/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t), f).toBe(false);
      expect(/(PRIVATE_KEY|MNEMONIC|SEED_PHRASE)\s*=\s*['"]?(0x)?[0-9a-fA-F]{64}/.test(t), f).toBe(false);
    }
  });

  it("contains no email addresses or absolute home paths", () => {
    for (const [f, t] of text) {
      expect(/(?<![\w.%+:/-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(t), f).toBe(false);
      expect(/\/(home|Users)\/[A-Za-z0-9_.-]+\//.test(t), f).toBe(false);
    }
  });

  it("ignores env files, databases and keystores", () => {
    const ignore = readFileSync(`${repo}.gitignore`, "utf8");
    for (const p of [".env", "*.sqlite", "data/", "keystores/", "*.keystore.json"]) expect(ignore).toContain(p);
  });
});
