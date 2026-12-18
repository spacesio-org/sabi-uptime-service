/*
 * Regression tests for the bugs fixed in the DB-perf PR (round 4).
 * Each test fails on the code before its fix and passes after it.
 * Runs on a real in-memory SQLite database built from the real schema (knex_init_db + knex migrations).
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { R } = require("redbean-node");
const knex = require("knex");
const dayjs = require("dayjs");
dayjs.extend(require("dayjs/plugin/utc"));
dayjs.extend(require("../../server/modules/dayjs/plugin/timezone"));

const { UptimeKumaServer } = require("../../server/uptime-kuma-server");

// Stub the server singleton so no express/socket.io server or dist/index.html is needed
const fakeServer = {
    maintenanceList: {},
    io: undefined,
    getMaintenance(id) {
        return this.maintenanceList[id] || null;
    },
    async getTimezone() {
        return "UTC";
    },
    getTimezoneOffset() {
        return "+00:00";
    },
};
UptimeKumaServer.instance = fakeServer;

const Database = require("../../server/database");
const Monitor = require("../../server/model/monitor");
const {
    getImportantHeartbeatListCount,
    getImportantHeartbeatListPaged,
    getMonitorBeats,
} = require("../../server/client");
const { Settings } = require("../../server/settings");
const { UP, DOWN } = require("../../src/util");

const ROOT = path.join(__dirname, "../..");

let knexInstance;

/**
 * Insert a monitor row
 * @param {object} fields columns
 * @returns {Promise<number>} id
 */
async function insertMonitor(fields) {
    const [ id ] = await R.knex("monitor").insert({
        user_id: 1,
        type: "http",
        url: "https://example.com",
        interval: 60,
        ...fields,
    });
    return id;
}

/**
 * Insert a heartbeat row
 * @param {number} monitorID monitor id
 * @param {object} fields columns
 * @returns {Promise<number>} id
 */
async function insertBeat(monitorID, fields = {}) {
    const [ id ] = await R.knex("heartbeat").insert({
        monitor_id: monitorID,
        status: UP,
        time: dayjs.utc().subtract(10, "minute").format("YYYY-MM-DD HH:mm:ss.SSS"),
        msg: "secret message",
        ping: 10,
        important: 0,
        ...fields,
    });
    return id;
}

test.before(async () => {
    const Dialect = require("knex/lib/dialects/sqlite3/index.js");
    Dialect.prototype._driver = () => require("@louislam/sqlite3");
    knexInstance = knex({
        client: Dialect,
        connection: { filename: ":memory:" },
        useNullAsDefault: true,
        pool: { min: 1,
            max: 1 },
    });
    R.setup(knexInstance);
    R.freeze(true);
    await R.autoloadModels(path.join(ROOT, "server/model"));
    const { createTables } = require("../../db/knex_init_db.js");
    await createTables();
    await R.knex.migrate.latest({ directory: path.join(ROOT, "db/knex_migrations") });
    Database.dbConfig = { type: "sqlite" };

    await R.knex("user").insert({ id: 1,
        username: "owner",
        password: "x",
        active: 1 });
    await R.knex("user").insert({ id: 2,
        username: "other",
        password: "x",
        active: 1 });
});

test.after(async () => {
    Settings.stopCacheCleaner();
    await knexInstance.destroy();
});

test("security: important heartbeat list/count never return another user's heartbeats", async () => {
    const mine = await insertMonitor({ name: "mine",
        user_id: 1 });
    const theirs = await insertMonitor({ name: "theirs",
        user_id: 2 });
    const myEvent = await insertBeat(mine, { important: 1,
        status: DOWN });
    await insertBeat(mine, { important: 0 });
    const theirEvent = await insertBeat(theirs, { important: 1,
        status: DOWN });

    // All monitors (monitorID == null): only user 1's events
    const all = await getImportantHeartbeatListPaged(1, null, 0, 100);
    assert.deepStrictEqual(all.map(bean => bean.id), [ myEvent ]);
    assert.strictEqual(await getImportantHeartbeatListCount(1, null), 1);
    assert.deepStrictEqual((await getImportantHeartbeatListPaged(2, null, 0, 100)).map(bean => bean.id), [ theirEvent ]);
    assert.strictEqual(await getImportantHeartbeatListCount(2, null), 1);

    // One monitor: own monitor unchanged, another user's monitor is empty
    assert.deepStrictEqual((await getImportantHeartbeatListPaged(1, mine, 0, 100)).map(bean => bean.id), [ myEvent ]);
    assert.strictEqual(await getImportantHeartbeatListCount(1, mine), 1);
    assert.deepStrictEqual(await getImportantHeartbeatListPaged(1, theirs, 0, 100), []);
    assert.strictEqual(await getImportantHeartbeatListCount(1, theirs), 0);

    // Response shape is the bean's toJSON(), unchanged for the owner
    assert.deepStrictEqual(Object.keys(JSON.parse(JSON.stringify(all[0]))), [
        "monitorID", "status", "time", "msg", "ping", "important", "duration", "retries",
    ]);
});

test("security: important heartbeat paging keeps ORDER BY time DESC / LIMIT / OFFSET within the user's monitors", async () => {
    const a = await insertMonitor({ name: "page-a",
        user_id: 1 });
    const b = await insertMonitor({ name: "page-b",
        user_id: 2 });
    const base = dayjs.utc().subtract(1, "hour");
    const mineIDs = [];
    for (let i = 0; i < 5; i++) {
        mineIDs.push(await insertBeat(a, { important: 1,
            time: base.add(i * 2, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") }));
        await insertBeat(b, { important: 1,
            time: base.add(i * 2 + 1, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") });
    }
    const page = await getImportantHeartbeatListPaged(1, a, 1, 2);
    assert.deepStrictEqual(page.map(bean => bean.id), [ mineIDs[3], mineIDs[2] ]);
});

test("security: getMonitorBeats only returns heartbeats of the user's own monitor", async () => {
    const mine = await insertMonitor({ name: "beats-mine",
        user_id: 1 });
    const theirs = await insertMonitor({ name: "beats-theirs",
        user_id: 2 });
    const old = await insertBeat(mine, { time: dayjs.utc().subtract(30, "hour").format("YYYY-MM-DD HH:mm:ss.SSS") });
    const recent1 = await insertBeat(mine, { time: dayjs.utc().subtract(2, "hour").format("YYYY-MM-DD HH:mm:ss.SSS") });
    const recent2 = await insertBeat(mine, { time: dayjs.utc().subtract(1, "hour").format("YYYY-MM-DD HH:mm:ss.SSS") });
    await insertBeat(theirs, { time: dayjs.utc().subtract(1, "hour").format("YYYY-MM-DD HH:mm:ss.SSS") });

    const rows = await getMonitorBeats(1, mine, 24);
    assert.deepStrictEqual(rows.map(row => row.id), [ recent1, recent2 ], "oldest first, within the period");
    assert.ok(!rows.some(row => row.id === old));
    // Same columns as before (SELECT * FROM heartbeat)
    const legacy = await R.getAll("SELECT * FROM heartbeat WHERE id = ?", [ recent1 ]);
    assert.deepStrictEqual(rows[0], legacy[0]);

    assert.deepStrictEqual(await getMonitorBeats(1, theirs, 24), [], "another user's monitor has no beats");
    await assert.rejects(getMonitorBeats(1, mine, null), /Invalid period/);
});

/**
 * Create a status page with one public group containing the given monitors
 * @param {string} slug status page slug
 * @param {number[]} monitorIDs monitors to put in the group
 * @returns {Promise<number>} status page id
 */
async function insertPublicStatusPage(slug, monitorIDs) {
    const [ statusPageID ] = await R.knex("status_page").insert({ slug,
        title: slug,
        icon: "",
        theme: "light" });
    const [ groupID ] = await R.knex("group").insert({ name: `${slug} group`,
        public: 1,
        status_page_id: statusPageID,
        weight: 1 });
    await R.knex("monitor_group").insert(monitorIDs.map((monitorID, i) => ({ monitor_id: monitorID,
        group_id: groupID,
        weight: i + 1 })));
    return statusPageID;
}

/**
 * Serve the API router on an ephemeral port and GET a path
 * @param {string} urlPath path to request
 * @returns {Promise<{status: number, body: string}>} response
 */
async function getFromApiRouter(urlPath) {
    const express = require("express");
    const app = express();
    app.use(require("../../server/routers/api-router"));
    const httpServer = await new Promise(resolve => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
        // Bypass the response cache: each check must hit the handler, and cache expiry timers would keep the process alive
        const res = await fetch(`http://127.0.0.1:${httpServer.address().port}${urlPath}`, {
            headers: { "x-apicache-bypass": "true" },
        });
        return { status: res.status,
            body: await res.text() };
    } finally {
        await new Promise(resolve => httpServer.close(resolve));
    }
}

test("badges: a public monitor without heartbeats gets an N/A badge instead of an error", async () => {
    const fresh = await insertMonitor({ name: "badge-no-beats" });
    await insertPublicStatusPage("badge-page", [ fresh ]);

    const status = await getFromApiRouter(`/api/badge/${fresh}/status`);
    assert.strictEqual(status.status, 200);
    assert.match(status.body, /<svg/);
    assert.match(status.body, /Status/);
    assert.match(status.body, /N\/A/);

    const responseBadge = await getFromApiRouter(`/api/badge/${fresh}/response`);
    assert.strictEqual(responseBadge.status, 200);
    assert.match(responseBadge.body, /<svg/);
    assert.match(responseBadge.body, /N\/A/);

    // Unchanged when there is a heartbeat
    await insertBeat(fresh, { status: UP,
        ping: 123 });
    const up = await getFromApiRouter(`/api/badge/${fresh}/status?label=x`);
    assert.match(up.body, /Up/);
    const ping = await getFromApiRouter(`/api/badge/${fresh}/response?label=y`);
    assert.match(ping.body, /123ms/);
});

test("UptimeCalculator.getUptimeCalculator: concurrent first calls share one init() and never see an unloaded calculator", async () => {
    const { UptimeCalculator } = require("../../server/uptime-calculator");
    const monitorID = await insertMonitor({ name: "calc-race" });
    const minuteKey = Math.floor(dayjs.utc().subtract(5, "minute").unix() / 60) * 60;
    await R.knex("stat_minutely").insert({ monitor_id: monitorID,
        timestamp: minuteKey,
        ping: 10,
        up: 7,
        down: 1 });

    let inits = 0;
    const originalInit = UptimeCalculator.prototype.init;
    UptimeCalculator.prototype.init = async function (...args) {
        inits++;
        // Let the other caller run while the DB reads are in flight
        await new Promise(resolve => setTimeout(resolve, 20));
        return originalInit.apply(this, args);
    };
    try {
        // What the second caller sees at the moment it gets the calculator (it would update()/read it right away)
        let seenBySecondCaller = null;
        const [ a, b ] = await Promise.all([
            UptimeCalculator.getUptimeCalculator(monitorID),
            // Second caller starts while the first init() is still loading
            new Promise(resolve => setTimeout(resolve, 5))
                .then(() => UptimeCalculator.getUptimeCalculator(monitorID))
                .then(calculator => {
                    seenBySecondCaller = calculator.minutelyUptimeDataList.length();
                    return calculator;
                }),
        ]);
        assert.strictEqual(a, b, "same calculator");
        assert.strictEqual(inits, 1, "init() ran once");
        // Both callers see the loaded data (the old code returned the calculator to the second caller before init())
        const reference = new UptimeCalculator();
        await originalInit.call(reference, monitorID);
        assert.ok(reference.minutelyUptimeDataList.length() > 0);
        assert.strictEqual(seenBySecondCaller, reference.minutelyUptimeDataList.length(), "second caller got a loaded calculator");
        assert.strictEqual(b.minutelyUptimeDataList.length(), reference.minutelyUptimeDataList.length());
        assert.deepStrictEqual(b.get24Hour(), reference.get24Hour());
        assert.strictEqual(await UptimeCalculator.getUptimeCalculator(monitorID), a, "registered after init()");
    } finally {
        UptimeCalculator.prototype.init = originalInit;
        await UptimeCalculator.remove(monitorID);
    }

    // A failed init() is not left registered (the old code kept an empty calculator forever)
    UptimeCalculator.prototype.init = async () => {
        throw new Error("db down");
    };
    try {
        await assert.rejects(UptimeCalculator.getUptimeCalculator(monitorID), /db down/);
    } finally {
        UptimeCalculator.prototype.init = originalInit;
    }
    const retried = await UptimeCalculator.getUptimeCalculator(monitorID);
    assert.ok(retried.minutelyUptimeDataList.length() > 0, "loaded on retry");
    await UptimeCalculator.remove(monitorID);
});
