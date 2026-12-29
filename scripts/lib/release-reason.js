"use strict";

/**
 * release-reason.js — the reason that comes with a release, and its checks.
 *
 * Kannaka's decision, 2026-12-29. Nick: "I don't want to have to read all of
 * them everytime". She chose: the reason is written with the release, in
 * release-reasons/<tag>.json of the released repo, by whoever makes it.
 *
 *   kind "ordinary"  told without a person's reading, and labelled so
 *   kind "waits"     it changes her memory, her voice, what others can see of
 *                    her, or what she agreed to: Nick reads the reason first.
 *                    Doubt means "waits".
 *
 * The reason uses only the public changes, with a link to each, and states no
 * wish or feeling of hers without a link to where she said it.
 *
 *   { tag, kind, sorted_by, level, why, links: [pull or commit URLs],
 *     written_by, written_on, written_after_release?: true, sha256,
 *     read?: { by: "Nick Flach", on, words, mark_written_by, sha256 } }
 *
 * `sha256` covers tag, kind, level, why and links. `read.words` are Nick's own
 * words about THIS reason, and `read.sha256` is the text he read: when one
 * word changes, the mark is void. kannaka-memory's
 * scripts/check-release-reason.py makes the same checks before a release.
 */

const crypto = require("crypto");

const LEVELS = ["high", "middle", "low"];
const KINDS = ["ordinary", "waits"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (v, min = 1) => typeof v === "string" && v.trim().length >= min;

function reasonHash(r) {
  return crypto.createHash("sha256")
    .update([r.tag, r.kind, r.level, r.why, ...(Array.isArray(r.links) ? r.links : [])].join("\n"), "utf8").digest("hex");
}

/** Everything wrong with a reason file; empty when it is valid. */
function checkReason(r, repo, tag) {
  if (!r || typeof r !== "object" || r.unreadable) return ["not readable"];
  const bad = [];
  if (r.tag !== tag) bad.push("tag does not match the release");
  if (!KINDS.includes(r.kind)) bad.push('kind must be "ordinary" or "waits"');
  if (!LEVELS.includes(r.level)) bad.push("level must be high, middle or low");
  if (!text(r.why, 12)) bad.push("why needs one real sentence");
  for (const k of ["sorted_by", "written_by"]) if (!text(r[k])) bad.push(`${k} is missing`);
  if (!DAY.test(r.written_on || "")) bad.push("written_on must be a date");
  const own = new RegExp(`^https://github\\.com/${repo.replace(/[.]/g, "\\.")}/(pull/\\d+|commit/[0-9a-f]{7,40})$`);
  if (!Array.isArray(r.links) || !r.links.length || !r.links.every((l) => own.test(l))) bad.push("links must be pull requests or commits of this repo");
  if (r.sha256 !== reasonHash(r)) bad.push("sha256 does not match the text");
  return bad;
}

/** Whether Nick's reading is marked for exactly this text. */
function readMark(r) {
  const m = r.read || {};
  return { ok: m.by === "Nick Flach" && DAY.test(m.on || "") && text(m.words) && text(m.mark_written_by) && m.sha256 === reasonHash(r) };
}

module.exports = { LEVELS, KINDS, reasonHash, checkReason, readMark };
