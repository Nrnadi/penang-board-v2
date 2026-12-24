const express = require("express");
const path = require("path");
const { Pool } = require("pg");

const app = express();
const PORT = process.env.PORT || 3000;
const EDIT_PIN = process.env.EDIT_PIN || "";

if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PERIODS = ["daily", "weekly", "monthly"];
const STATUSES = ["todo", "doing", "done"];
const PRIOS = ["normal", "urgent"];
const BUCKET_FORMAT = {
  daily: /^\d{4}-\d{2}-\d{2}$/,
  weekly: /^\d{4}-\d{2}-W[1-4]$/,
  monthly: /^\d{4}-\d{2}$/,
};
const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// anyone can view; every change needs the PIN (when EDIT_PIN is set)
const needPin = (req, res, next) => {
  if (EDIT_PIN && req.get("x-pin") !== EDIT_PIN)
    return res.status(401).json({ error: "pin" });
  next();
};

const clean = (t) => ({
  ...t,
  created: Number(t.created),
  done_at: t.done_at === null || t.done_at === undefined ? null : Number(t.done_at),
});

// ---------- tasks ----------
app.get("/api/tasks", wrap(async (req, res) => {
  const r = await pool.query("select * from tasks order by created");
  res.json(r.rows.map(clean));
}));

app.post("/api/tasks", needPin, wrap(async (req, res) => {
  const { title, owner, location, period, bucket, due, priority, note } = req.body;
  if (!title || !String(title).trim() || !PERIODS.includes(period) ||
      !BUCKET_FORMAT[period].test(String(bucket || "")))
    return res.status(400).json({ error: "bad input" });
  await pool.query(
    `insert into tasks (id, title, owner, location, period, status, created, bucket, year,
                        due, priority, note, archived)
     values ($1,$2,$3,$4,$5,'todo',$6,$7,$8,$9,$10,$11,false)`,
    [
      newId(),
      String(title).trim().slice(0, 200),
      String(owner || "").slice(0, 40),
      String(location || "").trim().slice(0, 100),
      period,
      Date.now(),
      bucket,
      parseInt(bucket.slice(0, 4), 10),
      isDate(due) ? due : "",
      PRIOS.includes(priority) ? priority : "normal",
      String(note || "").slice(0, 500),
    ]
  );
  res.sendStatus(201);
}));

app.patch("/api/tasks/:id", needPin, wrap(async (req, res) => {
  const rules = {
    status: (v) => (STATUSES.includes(v) ? v : null),
    priority: (v) => (PRIOS.includes(v) ? v : null),
    title: (v) => String(v).trim().slice(0, 200) || null,
    owner: (v) => String(v).slice(0, 40),
    location: (v) => String(v).trim().slice(0, 100),
    due: (v) => (v === "" || isDate(v) ? v : null),
    note: (v) => String(v).slice(0, 500),
    archived: (v) => (typeof v === "boolean" ? v : null),
  };
  const sets = [];
  const vals = [];
  for (const key of Object.keys(rules)) {
    if (key in req.body) {
      const v = rules[key](req.body[key]);
      if (v === null) return res.sendStatus(400);
      vals.push(v);
      sets.push(key + "=$" + vals.length);
      if (key === "status") {
        vals.push(v === "done" ? Date.now() : null);
        sets.push("done_at=$" + vals.length);
      }
    }
  }
  if (!sets.length) return res.sendStatus(400);
  vals.push(req.params.id);
  await pool.query("update tasks set " + sets.join(",") + " where id=$" + vals.length, vals);
  res.sendStatus(204);
}));

// permanent delete (History page, needs PIN)
app.delete("/api/tasks/:id", needPin, wrap(async (req, res) => {
  await pool.query("delete from tasks where id=$1", [req.params.id]);
  res.sendStatus(204);
}));

// ---------- task list (presets) ----------
app.get("/api/presets", wrap(async (req, res) => {
  const r = await pool.query("select id, name, active from task_list order by sort");
  res.json(r.rows);
}));

app.post("/api/presets", needPin, wrap(async (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: "bad input" });
  const dup = await pool.query("select id from task_list where lower(name)=lower($1)", [name]);
  if (dup.rows.length) {
    await pool.query("update task_list set active=true where id=$1", [dup.rows[0].id]);
  } else {
    await pool.query("insert into task_list (id, name, active, sort) values ($1,$2,true,$3)",
      [newId(), name, Date.now()]);
  }
  res.sendStatus(201);
}));

app.patch("/api/presets/:id", needPin, wrap(async (req, res) => {
  if (typeof req.body.active !== "boolean") return res.sendStatus(400);
  await pool.query("update task_list set active=$1 where id=$2", [req.body.active, req.params.id]);
  res.sendStatus(204);
}));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "server" });
});

// ---------- start up: create / upgrade tables ----------
const pad = (n) => String(n).padStart(2, "0");
function bucketFrom(period, created) {
  const d = new Date(Number(created) + 8 * 3600 * 1000); // Malaysia time
  const ym = d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1);
  if (period === "daily") return ym + "-" + pad(d.getUTCDate());
  if (period === "weekly") return ym + "-W" + Math.min(4, Math.ceil(d.getUTCDate() / 7));
  return ym;
}

const SEED = [
  "Chemical Coil Cleaning", "CT Service", "AHU Service", "FCU Daily Service","Meeting"
  "REPORT", "Motor/Blower/Bearing", "CT Chemical Treatment", "Order spare parts", "Audit", "Complaint"
];

async function start() {
  await pool.query(`create table if not exists tasks (
    id text primary key, title text not null, owner text,
    period text not null, status text not null default 'todo',
    created bigint not null)`);

  for (const col of [
    "due text default ''",
    "priority text default 'normal'",
    "note text default ''",
    "bucket text",
    "location text default ''",
    "year integer",
    "archived boolean default false",
    "done_at bigint",
  ]) {
    await pool.query("alter table tasks add column if not exists " + col);
  }

  // fix up older tasks: fill in bucket, year, archived
  const old = await pool.query(
    "select id, period, created, bucket from tasks where bucket is null or year is null or archived is null");
  for (const t of old.rows) {
    const b = t.bucket || bucketFrom(t.period, t.created);
    await pool.query("update tasks set bucket=$1, year=$2, archived=coalesce(archived,false) where id=$3",
      [b, parseInt(b.slice(0, 4), 10), t.id]);
  }

  await pool.query(`create table if not exists task_list (
    id text primary key, name text not null, active boolean not null default true,
    sort bigint not null)`);
  const n = await pool.query("select count(*)::int as c from task_list");
  if (n.rows[0].c === 0) {
    let s = Date.now();
    for (const name of SEED)
      await pool.query("insert into task_list (id, name, active, sort) values ($1,$2,true,$3)",
        [newId(), name, s++]);
  }

  app.listen(PORT, "0.0.0.0", () => console.log("Running on port " + PORT));
}

start().catch((e) => {
  console.error("Database error:", e.message);
  process.exit(1);
});
