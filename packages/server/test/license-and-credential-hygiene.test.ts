import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");
const REFERENCES_DIR = path.join(REPO_ROOT, "references");

/**
 * SHA-256 digests of upstream OAuth Client IDs (both raw and base64-encoded variants)
 * from `references/hermes-agent` and `references/pi` so the test never embeds
 * any upstream credential literal inside `packages/`.
 */
const FORBIDDEN_UPSTREAM_OAUTH_CLIENT_ID_SHA256 = new Set([
  "584341c2f0e88ad1f7c6856553d81dc4776ff42c43951daed3e2d8d91552eaa2",
  "fc4a96169fe01f75d65c97ae2801d04b63069e895aa9be580d939858646e9b60",
  "61a78c7973731798b0a57ea32dfdf330dc5f2274df5a85e6798f0c38d66f24ee",
  "4d04f832d33f948ff4546c81924379506a862f1621adbecea30c28b673e836d1",
  "7f86a8cf9036d74221a1bb153ca9d6cf322b5ddcd442f89605074da2ac2a816f",
  "473668f2b13c71009d028ff0ef74c2cf76e71cbdd33b76e69fcc42d7e59aca4b",
  "fd5a3166da1ef365ef6a545e3d7290dc20e4be54e449103397128b8c9b343abb",
  "9954bfea80f3d9092fcfed1cf263006469bc818ce55ee7114580fe2a8142af71"
]);

const SCANNABLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".html",
  ".css",
  ".md",
  ".yml",
  ".yaml"
]);

function collectFilesRecursively(dir: string, ignoreDirs = new Set(["node_modules", "dist", ".git"])): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(full, ignoreDirs));
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function harvestUpstreamOAuthIdsFromReferencesIfPresent(): Set<string> {
  const dynamicHashes = new Set<string>();
  const candidateFiles = [
    path.join(REFERENCES_DIR, "hermes-agent", "hermes_cli", "auth_constants.py"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "anthropic.ts"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "openai-codex.ts"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "github-copilot.ts"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "kimi-coding.ts"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "meta.ts"),
    path.join(REFERENCES_DIR, "pi", "packages", "ai", "src", "auth", "oauth", "xai.ts")
  ];

  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    const assignMatches = content.matchAll(
      /(?:CLIENT_ID|OAUTH_CLIENT_ID)\s*=\s*(?:decode\()?\s*["']([^"']{12,})["']/g
    );
    for (const m of assignMatches) {
      const raw = m[1].trim();
      dynamicHashes.add(sha256(raw));
      try {
        const decoded = Buffer.from(raw, "base64").toString("utf8");
        if (decoded && /^[\x20-\x7E]{10,}$/.test(decoded)) {
          dynamicHashes.add(sha256(decoded));
        }
      } catch {
        // ignore non-base64
      }
    }
  }
  return dynamicHashes;
}

describe("Ticket 20 — Open-Source Third-Party License & Zero-Upstream-Credential Hygiene", () => {
  test("THIRD_PARTY_LICENSES.md documents @earendil-works/pi-ai and all adapted MIT / Apache-2.0 reference notices with Apache-2.0 modification disclosures", () => {
    const licenseFile = path.join(REPO_ROOT, "THIRD_PARTY_LICENSES.md");
    expect(fs.existsSync(licenseFile)).toBe(true);

    const text = fs.readFileSync(licenseFile, "utf8");
    expect(text.length).toBeGreaterThan(1500);

    // Runtime dependencies & direct attributions
    expect(text).toContain("@earendil-works/pi-ai");
    expect(text).toContain("Copyright (c) 2026 Earendil Inc.");
    expect(text).toContain("Copyright (c) 2026 DeepSeek");
    expect(text).toContain("Copyright (c) 2025 Nous Research");
    expect(text).toContain("Copyright 2024 Block, Inc.");
    expect(text).toContain("NVIDIA-Labs Open Computer Agent (NOCA)");
    expect(text).toContain("Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES");
    expect(text).toContain("ggml-org/llama.cpp");
    expect(text).toContain("ggml-org/whisper.cpp");
    expect(text).toContain("h2oai/h2o-lightning-4b-gguf");

    // Both MIT and Apache-2.0 license notices + Apache-2.0 modification disclosures + Hermes OAuth non-reuse notice
    expect(text).toMatch(/MIT License/);
    expect(text).toMatch(/Apache License[\s\S]*Version 2\.0/);
    expect(text).toMatch(/Modifications|Clean TypeScript Re-Implementation/i);
    expect(text).toMatch(/Google Cloud OAuth Client ID/i);
  });

  test("zero upstream OAuth client IDs or hardcoded live secrets exist anywhere in packages/", () => {
    const allPackageFiles = collectFilesRecursively(PACKAGES_DIR);
    expect(allPackageFiles.length).toBeGreaterThan(40);

    const forbiddenHashes = new Set([
      ...FORBIDDEN_UPSTREAM_OAUTH_CLIENT_ID_SHA256,
      ...harvestUpstreamOAuthIdsFromReferencesIfPresent()
    ]);

    const googleOAuthClientPattern = /\b[0-9]{8,}-[a-z0-9_.-]+\.apps\.googleusercontent\.com\b/i;
    const hardcodedProductionSecretPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: "PEM private key", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
      { label: "OpenAI project secret key", regex: /\bsk-proj-[A-Za-z0-9_-]{24,}\b/ },
      { label: "Anthropic live API key", regex: /\bsk-ant-api03-[A-Za-z0-9_-]{24,}\b/ },
      { label: "GitHub PAT", regex: /\bgh[po]_[A-Za-z0-9]{30,}\b/ },
      { label: "Slack bot token", regex: /\bxoxb-[0-9]{10,}-[0-9]{10,}-[A-Za-z0-9]{16,}\b/ },
      { label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
      { label: "AWS access key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ }
    ];

    const violations: string[] = [];

    for (const filePath of allPackageFiles) {
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const content = fs.readFileSync(filePath, "utf8");

      // 1. Check EVERY file in packages/ (src + test + configs) for Google Cloud OAuth Client IDs
      const googleMatch = content.match(googleOAuthClientPattern);
      if (googleMatch) {
        violations.push(`${rel}: contains Google OAuth Client ID (${googleMatch[0]})`);
      }

      // 2. Check EVERY quoted string literal in packages/ (src + test + configs) against upstream OAuth Client ID hashes
      for (const literalMatch of content.matchAll(/["'`]([^"'`\r\n]{12,120})["'`]/g)) {
        const candidate = literalMatch[1].trim();
        if (forbiddenHashes.has(sha256(candidate))) {
          violations.push(`${rel}: contains copied upstream OAuth Client ID`);
        }
      }

      // 3. Check production source files (packages/*/src/**) for hardcoded live secrets/keys
      const isProductionSource = /^packages\/[^/]+\/src\//.test(rel);
      if (isProductionSource) {
        for (const rule of hardcodedProductionSecretPatterns) {
          if (rule.regex.test(content)) {
            violations.push(`${rel}: contains hardcoded ${rule.label}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
