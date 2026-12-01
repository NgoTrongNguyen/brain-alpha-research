import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assessResearch, goodGrades, researchQuality } from "./evaluate.mjs";

const gradeFilter = " AND json_extract(jobs.result, '$.grade') IN (" + goodGrades.map(g => "'" + g + "'").join(",") + ")";
const activeCount = "SELECT count(*) AS count FROM submissions JOIN jobs ON jobs.id = submissions.job_id WHERE submissions.universe = ? AND submissions.state = 'ACTIVE'";

function decode(row) {
  if (!row) return null;
  return { ...row, candidate: JSON.parse(row.candidate), result: JSON.parse(row.result) };
}

export class ResearchStore {
  #db;

  constructor(path) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS field_catalog (
        universe TEXT NOT NULL, id TEXT NOT NULL, domain TEXT NOT NULL, polarity INTEGER NOT NULL,
        PRIMARY KEY(universe, id)
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        candidate TEXT NOT NULL,
        state TEXT NOT NULL,
        simulation_url TEXT,
        alpha_id TEXT,
        result TEXT NOT NULL DEFAULT 'null',
        updated_at INTEGER NOT NULL,
        retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS submitted (
        alpha_id TEXT PRIMARY KEY,
        reference TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_alphas (
        alpha_id TEXT PRIMARY KEY,
        alpha TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alpha_names (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id),
        number INTEGER UNIQUE,
        name TEXT NOT NULL,
        remote INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS submissions (
        alpha_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id),
        universe TEXT NOT NULL,
        state TEXT NOT NULL,
        retry_at INTEGER NOT NULL DEFAULT 0,
        message TEXT,
        submitted_at TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close() {
    this.#db.close();
  }

  fieldCatalog(universe) {
    return this.#db.prepare("SELECT id, domain, polarity FROM field_catalog WHERE universe = ? ORDER BY id").all(universe);
  }

  fieldCursor(universe) {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get("fields:" + universe);
    return row ? JSON.parse(row.value) : { topic: 0, offsets: {}, restartAt: 0 };
  }

  saveFieldPage(universe, fields, cursor) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const save = this.#db.prepare("INSERT OR REPLACE INTO field_catalog VALUES (?, ?, ?, ?)");
      for (const field of fields) save.run(universe, field.id, field.domain, field.polarity);
      this.#db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run("fields:" + universe, JSON.stringify(cursor));
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  bindAccount(id) {
    this.#db.prepare("INSERT OR IGNORE INTO meta VALUES ('brain_user', ?)").run(id);
    if (this.#db.prepare("SELECT value FROM meta WHERE key = 'brain_user'").get().value !== id) {
      throw new Error("Kho này thuộc tài khoản BRAIN khác. Dùng --db để chọn kho riêng.");
    }
  }

  countSubmittable(universe, goodOnly = false) {
    return this.#db.prepare(`
      SELECT count(DISTINCT alpha_id) AS count FROM jobs
      WHERE state = 'SUBMITTABLE' AND json_extract(candidate, '$.settings.universe') = ?
    ` + (goodOnly ? gradeFilter : "")).get(universe).count;
  }

  countSubmitted(universe, goodOnly = false) {
    return this.#db.prepare(activeCount + (goodOnly ? gradeFilter : ""))
      .get(universe).count;
  }

  setTarget(universe, desired, reset = false, autoSubmit = false, goodOnly = false) {
    const key = `${autoSubmit ? "submission-target" : "target"}:${universe}${goodOnly ? ":good" : ""}`;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.#db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
      const current = autoSubmit ? this.countSubmitted(universe, goodOnly) : this.countSubmittable(universe, goodOnly);
      const baseline = reset || !previous ? current : JSON.parse(previous.value).baseline;
      this.#db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, JSON.stringify({ baseline, desired }));
      this.#db.exec("COMMIT");
      return { baseline, desired };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  submission(alphaId) {
    return alphaId ? this.#db.prepare("SELECT * FROM submissions WHERE alpha_id = ?").get(alphaId) : undefined;
  }

  outstandingSubmission() {
    return this.#db.prepare("SELECT * FROM submissions WHERE state IN ('STARTING', 'PENDING') LIMIT 1").get();
  }

  reserveSubmission(job, targetTotal, goodOnly = false) {
    const now = Date.now();
    const universe = job.candidate.settings.universe;
    const limit = targetTotal ?? Number.MAX_SAFE_INTEGER;
    const { changes } = this.#db.prepare(`
      INSERT INTO submissions (alpha_id, job_id, universe, state, retry_at, updated_at)
      SELECT ?, ?, ?, 'STARTING', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM submissions WHERE state IN ('STARTING', 'PENDING'))
        AND (${activeCount}${goodOnly ? gradeFilter : ""}) < ?
        ${goodOnly ? "AND EXISTS (SELECT 1 FROM jobs WHERE id = ? " + gradeFilter + ")" : ""}
      ON CONFLICT(alpha_id) DO UPDATE SET state = 'STARTING', retry_at = excluded.retry_at,
        updated_at = excluded.updated_at, message = null
      WHERE submissions.state = 'DEFERRED' AND submissions.retry_at <= excluded.updated_at
    `).run(job.alpha_id, job.id, universe, now + 35_000, now, universe, limit, ...(goodOnly ? [job.id] : []));
    return changes === 1 ? this.submission(job.alpha_id) : null;
  }

  noteUnsentSubmission(job, state, { retryAt = 0, message = null } = {}) {
    this.#db.prepare(`
      INSERT INTO submissions (alpha_id, job_id, universe, state, retry_at, message, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(alpha_id) DO UPDATE SET state = excluded.state, retry_at = excluded.retry_at,
        message = excluded.message, updated_at = excluded.updated_at
      WHERE submissions.state = 'DEFERRED'
    `).run(job.alpha_id, job.id, job.candidate.settings.universe, state, retryAt, message, Date.now());
  }

  advanceSubmission(previous, state, { retryAt = 0, message = null, submittedAt = null } = {}) {
    const { changes } = this.#db.prepare(`
      UPDATE submissions SET state = ?, retry_at = ?, message = ?, submitted_at = ?, updated_at = ?
      WHERE alpha_id = ? AND state = ? AND updated_at = ?
    `).run(state, retryAt, message, submittedAt, Math.max(Date.now(), previous.updated_at + 1),
      previous.alpha_id, previous.state, previous.updated_at);
    return changes === 1;
  }

  accountAlphas() {
    return this.#db.prepare("SELECT alpha FROM account_alphas").all().map(({ alpha }) => JSON.parse(alpha));
  }

  updateArchivedGrade(id, grade) {
    this.#db.prepare(`UPDATE jobs SET result = json_set(result, '$.grade', ?)
      WHERE alpha_id = ? AND state = 'SUBMITTABLE' AND json_extract(result, '$.grade') IS NOT ?`).run(grade, id, grade);
  }

  rememberAccountAlpha(alpha) {
    this.#db.prepare(`
      INSERT INTO account_alphas VALUES (?, ?)
      ON CONFLICT(alpha_id) DO UPDATE SET alpha = excluded.alpha
    `).run(alpha.alphaId, JSON.stringify(alpha));
    this.observeName(alpha.name);
  }

  observeName(name) {
    const match = /^alpha\s+(\d+)$/i.exec(name?.trim() ?? "");
    const number = Number(match?.[1]);
    if (!Number.isSafeInteger(number) || number < 1) return;
    this.#db.prepare(`
      INSERT INTO meta VALUES ('alpha_number', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER)
    `).run(String(number));
  }

  alphaName(jobId) {
    return this.#db.prepare("SELECT name, remote FROM alpha_names WHERE job_id = ?").get(jobId);
  }

  allocateName(jobId) {
    this.#db.prepare(`
      INSERT OR IGNORE INTO alpha_names (job_id, number, name)
      SELECT ?, number, printf('Alpha %02d', number)
      FROM (
        SELECT 1 + max(
          coalesce((SELECT max(number) FROM alpha_names), 0),
          coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'alpha_number'), 0)
        ) AS number
      )
    `).run(jobId);
    return this.alphaName(jobId);
  }

  confirmName(jobId, name) {
    this.observeName(name);
    this.#db.prepare(`
      INSERT INTO alpha_names (job_id, name, remote) VALUES (?, ?, 1)
      ON CONFLICT(job_id) DO UPDATE SET name = excluded.name, remote = 1
    `).run(jobId, name);
  }

  markLocalName(jobId) {
    this.#db.prepare("UPDATE alpha_names SET remote = -1 WHERE job_id = ? AND remote = 0").run(jobId);
  }

  history() {
    return this.#db.prepare("SELECT * FROM jobs ORDER BY updated_at DESC, id").all().map(decode);
  }

  job(id) {
    return decode(this.#db.prepare("SELECT * FROM jobs WHERE id = ?").get(id));
  }

  enqueue(candidate) {
    this.#db.prepare("INSERT OR IGNORE INTO jobs (id, candidate, state, updated_at) VALUES (?, ?, 'READY', ?)")
      .run(candidate.id, JSON.stringify(candidate), Date.now());
    return this.job(candidate.id);
  }

  trackAccountDraft(candidate) {
    const now = Date.now();
    const { changes } = this.#db.prepare(`
      INSERT OR IGNORE INTO jobs (id, candidate, state, alpha_id, updated_at)
      SELECT ?, ?, 'CHECKING', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE alpha_id = ?)
    `).run(candidate.id, JSON.stringify(candidate), candidate.accountDraft, now, candidate.accountDraft);
    return changes === 1;
  }

  update(job, state, { location = job.simulation_url, alphaId = job.alpha_id,
    result = job.result, retryAt = job.retry_at, candidate } = {}) {
    const { changes } = this.#db.prepare(`
      UPDATE jobs
      SET state = ?, simulation_url = ?, alpha_id = ?, result = ?, retry_at = ?, updated_at = ?, candidate = COALESCE(?, candidate)
      WHERE id = ? AND state = ? AND updated_at = ?
    `).run(state, location, alphaId, JSON.stringify(result), retryAt, Math.max(Date.now(), job.updated_at + 1),
      candidate ? JSON.stringify(candidate) : null, job.id, job.state, job.updated_at);
    return changes === 1 ? this.job(job.id) : null;
  }

  references() {
    const references = new Map();
    const active = new Set(this.#db.prepare("SELECT alpha_id FROM submissions WHERE state = 'ACTIVE'").all().map(row => row.alpha_id));
    for (const { reference } of this.#db.prepare("SELECT reference FROM submitted").all()) {
      const entry = JSON.parse(reference);
      references.set(entry.alphaId, entry);
    }
    for (const alpha of this.accountAlphas()) {
      if (alpha.expression && (alpha.submitted || alpha.evaluation?.state === "SUBMITTABLE")) {
        references.set(alpha.alphaId, alpha);
      }
    }
    for (const { alpha_id: alphaId, candidate, result } of this.history()) {
      if (!alphaId || result?.state !== "SUBMITTABLE") continue;
      const existing = references.get(alphaId);
      references.set(alphaId, {
        ...existing,
        ...(active.has(alphaId) ? { submitted: true } : {}),
        alphaId,
        expression: candidate.expression,
        settings: candidate.settings,
        features: candidate.features,
        daily: existing?.daily?.length ? existing.daily : result.daily,
      });
    }
    return [...references.values()];
  }

  rememberSubmitted(reference) {
    this.#db.prepare(`
      INSERT INTO submitted VALUES (?, ?)
      ON CONFLICT(alpha_id) DO UPDATE SET reference = excluded.reference
    `).run(reference.alphaId, JSON.stringify({ ...reference, submitted: true }));
  }

  archive(job, evaluation, daily) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const research = assessResearch(daily, this.references(), job.alpha_id);
      const saved = this.update(job, "SUBMITTABLE", {
        result: { ...evaluation, daily, research },
        retryAt: 0,
      });
      this.#db.exec("COMMIT");
      return saved;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  reviewArchive(references = this.references()) {
    const byAlpha = new Map(references.map((reference) => [reference.alphaId, reference.daily]));
    return this.history().filter(({ state }) => state === "SUBMITTABLE").map((job) => {
      const daily = byAlpha.get(job.alpha_id) ?? job.result.daily ?? [];
      const research = assessResearch(daily, references, job.alpha_id);
      const result = { ...job.result, daily, research };
      return { ...job, result: { ...result, quality: researchQuality(result) } };
    }).sort((left, right) => (right.result.quality.score ?? -1) - (left.result.quality.score ?? -1)
      || right.result.quality.evidenceCoverage - left.result.quality.evidenceCoverage);
  }
}
