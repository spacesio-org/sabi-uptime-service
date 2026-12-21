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

test("hierarchy helpers terminate on a parent cycle and match the batched preload", async () => {
    const a = await insertMonitor({ name: "cyc-a" });
    const b = await insertMonitor({ name: "cyc-b",
        parent: a });
    const c = await insertMonitor({ name: "cyc-c",
        parent: b });
    // a -> c closes the cycle a -> b -> c -> a
    await R.knex("monitor").where({ id: a }).update({ parent: c });

    const withTimeout = (promise) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("did not terminate")), 2000)),
    ]);

    assert.deepStrictEqual(await withTimeout(Monitor.getAllChildrenIDs(a)), [ b, c ]);
    assert.deepStrictEqual(await withTimeout(Monitor.getAllPath(a, "cyc-a")), [ "cyc-b", "cyc-c", "cyc-a" ]);
    assert.strictEqual(await withTimeout(Monitor.isParentActive(a)), true);

    // Same results as the batched preparePreloadData (which already guarded cycles)
    const preload = await Monitor.preparePreloadData([
        { id: a,
            name: "cyc-a",
            active: 1 },
        { id: b,
            name: "cyc-b",
            active: 1 },
    ]);
    assert.deepStrictEqual(preload.childrenIDs.get(a), await Monitor.getAllChildrenIDs(a));
    assert.deepStrictEqual(preload.paths.get(a), await Monitor.getAllPath(a, "cyc-a"));
    assert.deepStrictEqual(preload.paths.get(b), await Monitor.getAllPath(b, "cyc-b"));

    // isUnderMaintenance walks parents; with a maintenance loaded it must still terminate
    fakeServer.maintenanceList = { 999: { isUnderMaintenance: async () => false } };
    try {
        assert.strictEqual(await withTimeout(Monitor.isUnderMaintenance(a)), false);
    } finally {
        fakeServer.maintenanceList = {};
    }

    // An inactive ancestor in the cycle is still reported
    await R.knex("monitor").where({ id: c }).update({ active: 0 });
    // isParentActive returns the raw `active` value (0), as before
    assert.strictEqual(!!await withTimeout(Monitor.isParentActive(a)), false);
    await R.knex("monitor").whereIn("id", [ a, b, c ]).update({ parent: null });
});

test("getAllPath / getAllChildrenIDs / isParentActive are unchanged without cycles", async () => {
    const root = await insertMonitor({ name: "tree-root" });
    const mid = await insertMonitor({ name: "tree-mid",
        parent: root,
        active: 0 });
    const leaf1 = await insertMonitor({ name: "tree-leaf1",
        parent: mid });
    const leaf2 = await insertMonitor({ name: "tree-leaf2",
        parent: root });
    assert.deepStrictEqual(await Monitor.getAllChildrenIDs(root), [ mid, leaf1, leaf2 ]);
    assert.deepStrictEqual(await Monitor.getAllPath(leaf1, "tree-leaf1"), [ "tree-root", "tree-mid", "tree-leaf1" ]);
    assert.deepStrictEqual(await Monitor.getAllPath(root, "tree-root"), [ "tree-root" ]);
    assert.strictEqual(!!await Monitor.isParentActive(leaf1), false);
    assert.strictEqual(await Monitor.isParentActive(leaf2), true);
});

test("getMonitorNotification / getMonitorTag chunk long IN lists", async () => {
    const [ tagID ] = await R.knex("tag").insert({ name: "chunk-tag",
        color: "#000" });
    const [ notificationID ] = await R.knex("notification").insert({ name: "chunk-n",
        config: "{}",
        active: 1,
        user_id: 1,
        is_default: 0 });
    const ids = [];
    for (let i = 0; i < 1200; i++) {
        ids.push(await insertMonitor({ name: `chunk-${i}` }));
    }
    await R.knex.batchInsert("monitor_tag", ids.map(id => ({ monitor_id: id,
        tag_id: tagID,
        value: "" })), 200);
    await R.knex.batchInsert("monitor_notification", ids.map(id => ({ monitor_id: id,
        notification_id: notificationID })), 200);

    // 1200 IDs: more than SQLite's historical 999 bound-parameter limit in one statement
    const tags = await Monitor.getMonitorTag(ids);
    const notifications = await Monitor.getMonitorNotification(ids);
    assert.strictEqual(tags.length, 1200);
    assert.strictEqual(notifications.length, 1200);
    assert.deepStrictEqual(Object.keys(tags[0]).sort(), [ "color", "monitor_id", "name", "tag_id", "value" ]);
    assert.deepStrictEqual(Object.keys(notifications[0]).sort(), [ "monitor_id", "notification_id" ]);
    assert.deepStrictEqual(await Monitor.getMonitorTag([]), []);

    // Above SQLite's bound-parameter limit (32766): one unchunked IN list failed with "too many SQL variables"
    const many = Array.from({ length: 40000 }, (_, i) => 1000000000 + i);
    assert.deepStrictEqual(await Monitor.getMonitorTag(many), []);
    assert.deepStrictEqual(await Monitor.getMonitorNotification(many), []);
});

test("getCertExpiry / public preload: malformed monitor_tls_info.info_json means no valid certificate instead of an error", async () => {
    const https = await insertMonitor({ name: "bad-tls-https",
        url: "https://bad-tls.example.com" });
    await R.knex("monitor_tls_info").insert({ monitor_id: https,
        info_json: "{not json" });
    const bean = await R.findOne("monitor", " id = ? ", [ https ]);

    assert.deepStrictEqual(await bean.getCertExpiry(https), {
        certExpiryDaysRemaining: "",
        validCert: false,
    });
    const preload = await Monitor.preparePublicPreloadData([{ id: https }], false, true);
    assert.deepStrictEqual(preload.certExpiry.get(https), {
        certExpiryDaysRemaining: "",
        validCert: false,
    });
    const json = await bean.toPublicJSON(false, true, preload);
    assert.strictEqual(json.validCert, false);
    assert.strictEqual(json.certExpiryDaysRemaining, "");
});

test("RSS feed items get a stable <guid> per outage (monitor id and down-since time)", async () => {
    const StatusPage = require("../../server/model/status_page");
    const down = await insertMonitor({ name: "rss-down" });
    const wentDown = dayjs.utc().subtract(10, "minute").format("YYYY-MM-DD HH:mm:ss.SSS");
    await insertBeat(down, { status: UP,
        important: 1,
        time: dayjs.utc().subtract(20, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") });
    // Status change to DOWN (important), then further DOWN beats
    await insertBeat(down, { status: DOWN,
        important: 1,
        time: wentDown });
    await insertBeat(down, { status: DOWN,
        time: dayjs.utc().subtract(5, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") });
    const statusPageID = await insertPublicStatusPage("rss-page", [ down ]);
    const statusPage = await R.findOne("status_page", " id = ? ", [ statusPageID ]);

    const rss = await StatusPage.renderRSS(statusPage, "rss-page");
    assert.match(rss, /<title><!\[CDATA\[rss-down is down\]\]><\/title>/);
    assert.ok(rss.includes(`<guid>${down}-${wentDown}</guid>`), rss);
    assert.ok(rss.includes(`has been down since ${wentDown}`), rss);
    assert.ok(!rss.includes("undefined"));

    // A monitor in two public groups of the page is one item
    const [ secondGroup ] = await R.knex("group").insert({ name: "rss second group",
        public: 1,
        status_page_id: statusPageID,
        weight: 2 });
    await R.knex("monitor_group").insert({ monitor_id: down,
        group_id: secondGroup,
        weight: 1 });
    assert.strictEqual((await StatusPage.renderRSS(statusPage, "rss-page")).split("<guid>").length - 1, 1);

    // A later beat of the same outage keeps the same guid
    await insertBeat(down, { status: DOWN,
        time: dayjs.utc().subtract(1, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") });
    assert.ok((await StatusPage.renderRSS(statusPage, "rss-page")).includes(`<guid>${down}-${wentDown}</guid>`));
});

test("getMonitor: the single-monitor JSON has the full pathName and is scoped to the user", async () => {
    const parent = await insertMonitor({ name: "gm-parent",
        type: "group",
        url: null });
    const child = await insertMonitor({ name: "gm-child",
        parent });
    const theirs = await insertMonitor({ name: "gm-theirs",
        user_id: 2 });

    // server.getMonitorJSONList() is what the getMonitor socket handler now uses
    const getMonitorJSONList = UptimeKumaServer.prototype.getMonitorJSONList;
    const list = await getMonitorJSONList.call(fakeServer, 1, child);
    const json = Object.values(list)[0];
    assert.strictEqual(json.id, child);
    assert.strictEqual(json.name, "gm-child");
    assert.strictEqual(json.pathName, "gm-parent / gm-child");
    assert.deepStrictEqual(await getMonitorJSONList.call(fakeServer, 1, theirs), {});

    // The old handler built the preload input without `name`
    const old = await Monitor.preparePreloadData([{ id: child,
        active: 1 }]);
    assert.deepStrictEqual(old.paths.get(child), [ "gm-parent", undefined ], "documents the old bug");
});

test("certificate notification: overlapping checks of one monitor send it once", async () => {
    const { Notification } = require("../../server/notification");
    const id = await insertMonitor({ name: "cert-claim" });
    const notificationList = [{ name: "n",
        config: JSON.stringify({ type: "dummy" }) }];
    const sent = [];
    const originalSend = Notification.send;
    const historyDuringSend = [];
    Notification.send = async (config, msg) => {
        // The history row is written only after a successful send, so a crash mid-send is retried later
        historyDuringSend.push(await R.getCell("SELECT COUNT(*) FROM notification_sent_history WHERE monitor_id = ?", [ id ]));
        // The send is a network call: let the other check run meanwhile
        await new Promise(resolve => setTimeout(resolve, 20));
        sent.push(msg);
        return "ok";
    };
    try {
        // Replaced and live monitor instance during restartMonitor
        const replaced = await R.findOne("monitor", " id = ? ", [ id ]);
        const live = await R.findOne("monitor", " id = ? ", [ id ]);
        const results = await Promise.allSettled([
            replaced.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, []),
            live.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, []),
        ]);
        // Old code: both sent, then the second INSERT failed on UNIQUE(type, monitor_id, days)
        assert.deepStrictEqual(results.map(r => r.status), [ "fulfilled", "fulfilled" ]);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(historyDuringSend, [ 0 ]);
        assert.deepStrictEqual(await R.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = ?", [ id ]), [ 7 ]);

        // A check for a larger threshold while the 7-day notification is in flight (stale empty snapshot)
        await R.exec("DELETE FROM notification_sent_history WHERE monitor_id = ?", [ id ]);
        sent.length = 0;
        await Promise.all([
            replaced.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, []),
            new Promise(resolve => setTimeout(resolve, 5)).then(() => live.sendCertNotificationByTargetDays("leaf", "server", 5, 14, notificationList, [])),
        ]);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(await R.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = ?", [ id ]), [ 7 ]);

        // Already sent: nothing more
        await live.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, null);
        assert.strictEqual(sent.length, 1);
    } finally {
        Notification.send = originalSend;
    }
});

test("certificate notification: a failed send leaves no history (retried later), a sent smaller threshold covers larger ones", async () => {
    const { Notification } = require("../../server/notification");
    const id = await insertMonitor({ name: "cert-release" });
    const monitor = await R.findOne("monitor", " id = ? ", [ id ]);
    const notificationList = [{ name: "n",
        config: JSON.stringify({ type: "dummy" }) }];
    const originalSend = Notification.send;
    let fail = true;
    const sent = [];
    Notification.send = async (config, msg) => {
        if (fail) {
            throw new Error("provider down");
        }
        sent.push(msg);
        return "ok";
    };
    try {
        // Every provider failed: no history row (as before), so the next check retries
        await monitor.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, []);
        assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM notification_sent_history WHERE monitor_id = ?", [ id ]), 0);
        fail = false;
        await monitor.sendCertNotificationByTargetDays("leaf", "server", 5, 7, notificationList, []);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(await R.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = ?", [ id ]), [ 7 ]);

        // A check whose history snapshot was loaded before the 7-day row was written (stale, empty):
        // the re-check right before sending sees the row, so nothing is sent
        await monitor.sendCertNotificationByTargetDays("leaf", "server", 5, 14, notificationList, []);
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(await R.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = ?", [ id ]), [ 7 ]);
    } finally {
        Notification.send = originalSend;
    }
});

test("index migration: creates the missing indexes, skips covered ones, the planner uses them, down/up round-trips", async () => {
    const migration = require("../../db/knex_migrations/2026-12-18-0000-add-db-perf-indexes.js");
    const indexNames = async (table) => (await R.knex.raw("SELECT name FROM pragma_index_list(?)", [ table ])).map(row => row.name);

    for (const { table, name } of migration.INDEXES) {
        assert.ok((await indexNames(table)).includes(name), `${name} on ${table}`);
    }

    const plan = async (sql, params) => (await R.knex.raw(`EXPLAIN QUERY PLAN ${sql}`, params)).map(row => row.detail).join(" | ");
    assert.match(await plan("SELECT * FROM monitor WHERE user_id = ? ORDER BY weight DESC, name", [ 1 ]), /monitor_user_id_weight_index/);
    assert.match(await plan("SELECT * FROM monitor WHERE push_token = ? AND active = 1", [ "x" ]), /monitor_push_token_index/);
    assert.match(await plan("SELECT id, parent, active FROM monitor WHERE parent = ?", [ 1 ]), /monitor_parent_index/);
    assert.match(await plan("SELECT monitor_id, tag_id FROM monitor_tag WHERE monitor_id IN (?, ?)", [ 1, 2 ]), /monitor_tag_monitor_id_lookup_index/);
    assert.match(await plan("SELECT * FROM monitor_tls_info WHERE monitor_id = ?", [ 1 ]), /monitor_tls_info_monitor_id_index/);
    assert.match(await plan("SELECT * FROM `group` WHERE public = 1 AND status_page_id = ? ORDER BY weight", [ 1 ]), /group_status_page_id_public_weight_index/);
    assert.match(await plan("SELECT monitor_id FROM monitor_group WHERE group_id = ? ORDER BY weight", [ 1 ]), /monitor_group_group_id_weight_index/);
    assert.match(await plan("SELECT monitor_id FROM monitor_notification WHERE notification_id = ?", [ 1 ]), /monitor_notification_notification_id_monitor_id_index/);

    // down drops exactly these, up recreates them (idempotent)
    await migration.down(R.knex);
    for (const { table, name } of migration.INDEXES) {
        assert.ok(!(await indexNames(table)).includes(name), `${name} dropped`);
    }
    await migration.up(R.knex);
    await migration.up(R.knex);
    for (const { table, name } of migration.INDEXES) {
        assert.ok((await indexNames(table)).includes(name), `${name} recreated`);
    }

    // An existing index with the same leading columns (e.g. old SQLite installs) is not duplicated
    await migration.down(R.knex);
    await R.knex.raw("CREATE INDEX legacy_tls_monitor ON monitor_tls_info (monitor_id)");
    await migration.up(R.knex);
    const tlsIndexes = await indexNames("monitor_tls_info");
    assert.ok(tlsIndexes.includes("legacy_tls_monitor"));
    assert.ok(!tlsIndexes.includes("monitor_tls_info_monitor_id_index"));
    await R.knex.raw("DROP INDEX legacy_tls_monitor");
    await migration.up(R.knex);

    // Old SQLite installs: patch10.sql's monitor_tag_monitor_id_index is used instead, and down keeps it
    await migration.down(R.knex);
    await R.knex.raw("CREATE INDEX monitor_tag_monitor_id_index ON monitor_tag (monitor_id)");
    await migration.up(R.knex);
    assert.ok(!(await indexNames("monitor_tag")).includes("monitor_tag_monitor_id_lookup_index"));
    await migration.down(R.knex);
    assert.ok((await indexNames("monitor_tag")).includes("monitor_tag_monitor_id_index"), "patch10 index kept on rollback");
    await R.knex.raw("DROP INDEX monitor_tag_monitor_id_index");
    await migration.up(R.knex);
});

test("security: chart data, clear events / heartbeats and delete only act on the user's own monitor", async () => {
    const { checkMonitorOwner, clearEvents, clearHeartbeats } = require("../../server/client");
    const mine = await insertMonitor({ name: "own-mine",
        user_id: 1 });
    const theirs = await insertMonitor({ name: "own-theirs",
        user_id: 2 });
    await insertBeat(theirs, { important: 1,
        msg: "their event" });
    await insertBeat(mine, { important: 1,
        msg: "my event" });

    await checkMonitorOwner(1, mine);
    await assert.rejects(checkMonitorOwner(1, theirs), /You do not own this monitor/);
    await assert.rejects(checkMonitorOwner(1, 987654321), /You do not own this monitor/);

    await assert.rejects(clearEvents(1, theirs), /You do not own this monitor/);
    await assert.rejects(clearHeartbeats(1, theirs), /You do not own this monitor/);
    assert.deepStrictEqual(await R.getAll("SELECT msg, important FROM heartbeat WHERE monitor_id = ?", [ theirs ]), [{ msg: "their event",
        important: 1 }]);

    // Unchanged for the owner
    await clearEvents(1, mine);
    assert.deepStrictEqual(await R.getAll("SELECT msg, important FROM heartbeat WHERE monitor_id = ?", [ mine ]), [{ msg: "",
        important: 0 }]);
    await clearHeartbeats(1, mine);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = ?", [ mine ]), 0);

    // getMonitorChartData uses the same check before loading the calculator
    const { chartSocketHandler } = require("../../server/socket-handlers/chart-socket-handler");
    const handlers = {};
    chartSocketHandler({ userID: 1,
        on: (event, fn) => {
            handlers[event] = fn;
        } });
    const chart = await new Promise(resolve => handlers.getMonitorChartData(theirs, 24, resolve));
    assert.deepStrictEqual(chart, { ok: false,
        msg: "You do not own this monitor." });
    const own = await new Promise(resolve => handlers.getMonitorChartData(mine, 24, resolve));
    assert.strictEqual(own.ok, true);
    const { UptimeCalculator } = require("../../server/uptime-calculator");
    await UptimeCalculator.remove(mine);
});

test("security: monitor tag add/edit/delete and delete monitor check ownership (server.js handlers)", async () => {
    // The socket handlers live in server.js (not loadable in a unit test); assert each one calls the check
    const fs = require("fs");
    const source = fs.readFileSync(path.join(ROOT, "server/server.js"), "utf8");
    for (const event of [ "addMonitorTag", "editMonitorTag", "deleteMonitorTag", "deleteMonitor", "clearEvents", "clearHeartbeats" ]) {
        const start = source.indexOf(`socket.on("${event}"`);
        assert.ok(start > 0, event);
        const body = source.slice(start, source.indexOf("socket.on(", start + 10));
        assert.match(body, /checkMonitor(Owner|Deletable)\(socket\.userID, monitorID\)|clear(Events|Heartbeats)\(socket\.userID, monitorID\)/, event);
    }
    const deleteBody = source.slice(source.indexOf("socket.on(\"deleteMonitor\""), source.indexOf("socket.on(", source.indexOf("socket.on(\"deleteMonitor\"") + 10));
    assert.ok(deleteBody.indexOf("checkMonitorDeletable") > 0, "delete checks ownership");
    assert.ok(deleteBody.indexOf("checkMonitorDeletable") < deleteBody.indexOf(".stop()"), "ownership checked before stopping the monitor");
    // An already-deleted monitor answers ok before anything is stopped, cleared or emitted
    assert.match(deleteBody, /if \(!await checkMonitorDeletable\(socket\.userID, monitorID\)\) \{[^}]*ok: true[^}]*\}\);\s*return;/);
    assert.match(deleteBody, /UptimeCalculator\.remove\(monitorID\)/, "calculator dropped on delete");
});

test("RSS: down-since falls back to the start of the DOWN streak (events cleared) and the pubDate is UTC", async () => {
    const StatusPage = require("../../server/model/status_page");
    const m = await insertMonitor({ name: "rss-streak" });
    const now = dayjs.utc();
    const at = (minutes) => now.subtract(minutes, "minute").format("YYYY-MM-DD HH:mm:ss.SSS");
    await insertBeat(m, { status: UP,
        time: at(30) });
    await insertBeat(m, { status: DOWN,
        time: at(20) });
    await insertBeat(m, { status: DOWN,
        time: at(10) });
    // No important rows at all (as after "Clear Events")
    const statusPageID = await insertPublicStatusPage("rss-streak-page", [ m ]);
    const statusPage = await R.findOne("status_page", " id = ? ", [ statusPageID ]);

    assert.deepStrictEqual(await StatusPage.getDownSince([ m ]), new Map([[ m, at(20) ]]));
    const rss = await StatusPage.renderRSS(statusPage, "rss-streak-page");
    assert.ok(rss.includes(`<guid>${m}-${at(20)}</guid>`), rss);
    assert.ok(rss.includes(`<pubDate>${dayjs.utc(at(20)).toDate().toUTCString()}</pubDate>`), rss);
    await insertBeat(m, { status: DOWN,
        time: at(1) });
    assert.ok((await StatusPage.renderRSS(statusPage, "rss-streak-page")).includes(`<guid>${m}-${at(20)}</guid>`));
});

test("cert-exp badge: an empty or malformed TLS info row gives the No/Bad Cert badge, not an error", async () => {
    const m = await insertMonitor({ name: "certexp-bad" });
    await insertPublicStatusPage("certexp-page", [ m ]);
    await R.knex("monitor_tls_info").insert({ monitor_id: m,
        info_json: "" });
    const res = await getFromApiRouter(`/api/badge/${m}/cert-exp`);
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /No\/Bad Cert/);
    for (const infoJSON of [ "{\"valid\":true}", "{\"valid\":true,\"certInfo\":{\"daysRemaining\":null}}", "1", "null" ]) {
        await R.knex("monitor_tls_info").where({ monitor_id: m }).update({ info_json: infoJSON });
        const other = await getFromApiRouter(`/api/badge/${m}/cert-exp?x=${encodeURIComponent(infoJSON)}`);
        assert.strictEqual(other.status, 200, infoJSON);
        assert.match(other.body, /No\/Bad Cert/, infoJSON);
    }
});

test("security: clearStatistics, addMonitorMaintenance and monitor parent only touch the user's own data", async () => {
    const { clearStatistics } = require("../../server/client");
    const mine = await insertMonitor({ name: "stats-mine",
        user_id: 1 });
    const theirs = await insertMonitor({ name: "stats-theirs",
        user_id: 2 });
    for (const id of [ mine, theirs ]) {
        await insertBeat(id);
        await R.knex("stat_minutely").insert({ monitor_id: id,
            timestamp: 1000 + id,
            ping: 1,
            up: 1,
            down: 0 });
    }
    await clearStatistics(1);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = ?", [ mine ]), 0);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM stat_minutely WHERE monitor_id = ?", [ mine ]), 0);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = ?", [ theirs ]), 1, "other user's heartbeats kept");
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM stat_minutely WHERE monitor_id = ?", [ theirs ]), 1, "other user's stats kept");

    // addMonitorMaintenance
    const { maintenanceSocketHandler } = require("../../server/socket-handlers/maintenance-socket-handler");
    const handlers = {};
    maintenanceSocketHandler({ userID: 1,
        on: (event, fn) => {
            handlers[event] = fn;
        } });
    const [ myMaintenance ] = await R.knex("maintenance").insert({ title: "mine",
        description: "",
        user_id: 1,
        strategy: "manual",
        active: 1 });
    const [ theirMaintenance ] = await R.knex("maintenance").insert({ title: "theirs",
        description: "",
        user_id: 2,
        strategy: "manual",
        active: 1 });
    await R.knex("monitor_maintenance").insert({ monitor_id: theirs,
        maintenance_id: theirMaintenance });
    const call = (...args) => new Promise(resolve => handlers.addMonitorMaintenance(...args, resolve));
    assert.strictEqual((await call(theirMaintenance, [{ id: mine }])).ok, false);
    assert.deepStrictEqual(await R.getCol("SELECT monitor_id FROM monitor_maintenance WHERE maintenance_id = ?", [ theirMaintenance ]), [ theirs ], "other user's links kept");
    assert.strictEqual((await call(myMaintenance, [{ id: theirs }])).ok, false);
    assert.strictEqual((await call(myMaintenance, [{ id: mine }])).ok, true);
    assert.deepStrictEqual(await R.getCol("SELECT monitor_id FROM monitor_maintenance WHERE maintenance_id = ?", [ myMaintenance ]), [ mine ]);

    // The other maintenance handlers reject another user's maintenance (and do not stop it)
    let stopped = false;
    fakeServer.maintenanceList = { [theirMaintenance]: { stop: () => {
        stopped = true;
    } } };
    try {
        for (const event of [ "addMaintenanceStatusPage", "getMonitorMaintenance", "getMaintenanceStatusPage", "deleteMaintenance", "pauseMaintenance", "resumeMaintenance" ]) {
            const args = event === "addMaintenanceStatusPage" ? [ theirMaintenance, []] : [ theirMaintenance ];
            const res = await new Promise(resolve => handlers[event](...args, resolve));
            assert.deepStrictEqual(res, { ok: false,
                msg: "Permission denied." }, event);
        }
    } finally {
        fakeServer.maintenanceList = {};
    }
    assert.strictEqual(stopped, false);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM maintenance WHERE id = ?", [ theirMaintenance ]), 1);

    // add / editMonitor parent checks (server.js handlers, not loadable in a unit test)
    const source = require("fs").readFileSync(path.join(ROOT, "server/server.js"), "utf8");
    const body = (event) => {
        const start = source.indexOf(`socket.on("${event}"`);
        return source.slice(start, source.indexOf("socket.on(", start + 10));
    };
    assert.match(body("add"), /checkParentGroup\(socket\.userID, monitor\.parent\)/);
    assert.match(body("editMonitor"), /Number\(monitor\.parent\) === Number\(monitor\.id\)/);
    assert.match(body("editMonitor"), /checkParentGroup\(socket\.userID, monitor\.parent\)/);
    assert.match(body("editMonitor"), /monitor\.parent != null/);
    assert.match(body("editMonitor"), /childIDs\.map\(Number\)\.includes\(Number\(monitor\.parent\)\)/);
    assert.match(body("clearStatistics"), /clearStatistics\(socket\.userID\)/);
    assert.match(body("clearStatistics"), /server\.monitorList\[monitorID\]\.active/, "paused monitors are not restarted");
});

test("sendHeartbeatListBatch: a failing batch falls back to per-monitor lists; RSS down-since ties; cert-exp override", async () => {
    const Heartbeat = require("../../server/model/heartbeat");
    const { sendHeartbeatListBatch, sendHeartbeatList } = require("../../server/client");
    const a = await insertMonitor({ name: "batch-fallback-a" });
    const b = await insertMonitor({ name: "batch-fallback-b" });
    await insertBeat(a);
    await insertBeat(b);
    const emitted = [];
    const socket = { emit: (event, id, list) => emitted.push([ event, id, list.map(row => row.id) ]) };
    const expected = [];
    const expectedSocket = { emit: (event, id, list) => expected.push([ event, id, list.map(row => row.id) ]) };
    await sendHeartbeatList(expectedSocket, a);
    await sendHeartbeatList(expectedSocket, b);
    const original = Heartbeat.getLatestRowsByMonitor;
    Heartbeat.getLatestRowsByMonitor = async () => {
        throw new Error("lock timeout");
    };
    try {
        await sendHeartbeatListBatch(socket, [ a, b ]);
    } finally {
        Heartbeat.getLatestRowsByMonitor = original;
    }
    assert.deepStrictEqual(emitted, expected, "every monitor still gets its list");

    // Down-since: a DOWN beat with the same time as the last UP beat (events cleared) is the outage start
    const StatusPage = require("../../server/model/status_page");
    const m = await insertMonitor({ name: "rss-tie" });
    const same = dayjs.utc().subtract(9, "minute").format("YYYY-MM-DD HH:mm:ss.SSS");
    await insertBeat(m, { status: UP,
        time: same });
    await insertBeat(m, { status: DOWN,
        time: same });
    await insertBeat(m, { status: DOWN,
        time: dayjs.utc().subtract(2, "minute").format("YYYY-MM-DD HH:mm:ss.SSS") });
    assert.deepStrictEqual(await StatusPage.getDownSince([ m ]), new Map([[ m, same ]]));

    // cert-exp: ?value= still overrides when the stored valid cert has no daysRemaining
    const c = await insertMonitor({ name: "certexp-override" });
    await insertPublicStatusPage("certexp-override-page", [ c ]);
    await R.knex("monitor_tls_info").insert({ monitor_id: c,
        info_json: "{\"valid\":true,\"certInfo\":{}}" });
    assert.match((await getFromApiRouter(`/api/badge/${c}/cert-exp`)).body, /No\/Bad Cert/);
    assert.match((await getFromApiRouter(`/api/badge/${c}/cert-exp?value=30`)).body, /30 days/);
    const withDate = await getFromApiRouter(`/api/badge/${c}/cert-exp?value=30&date=1`);
    assert.strictEqual(withDate.status, 200);
    assert.match(withDate.body, /<svg/);
});

test("cert-exp badge: ?date= shows validTo when only daysRemaining is missing; no certInfo gives No/Bad Cert", async () => {
    const c = await insertMonitor({ name: "certexp-date" });
    await insertPublicStatusPage("certexp-date-page", [ c ]);
    await R.knex("monitor_tls_info").insert({ monitor_id: c,
        info_json: "{\"valid\":true,\"certInfo\":{\"validTo\":\"2027-01-01\"}}" });
    const withDate = await getFromApiRouter(`/api/badge/${c}/cert-exp?date=true`);
    assert.strictEqual(withDate.status, 200);
    assert.match(withDate.body, /2027-01-01/);
    assert.doesNotMatch(withDate.body, /No\/Bad Cert/);
    // Unknown urgency: grey, not the "expired" down color
    const { badgeConstants } = require("../../src/util");
    assert.ok(withDate.body.includes(badgeConstants.naColor), withDate.body);
    assert.ok(!withDate.body.includes(badgeConstants.defaultDownColor), withDate.body);
    // Days are still "No/Bad Cert" without daysRemaining
    assert.match((await getFromApiRouter(`/api/badge/${c}/cert-exp?y=1`)).body, /No\/Bad Cert/);

    // ?value= with ?date= and no certInfo: nothing to show, so No/Bad Cert (was an empty message)
    await R.knex("monitor_tls_info").where({ monitor_id: c }).update({ info_json: "{\"valid\":true}" });
    assert.match((await getFromApiRouter(`/api/badge/${c}/cert-exp?value=30&date=1&z=1`)).body, /No\/Bad Cert/);
    // Empty validTo with ?date=, and a non-numeric ?value= / daysRemaining: nothing usable to show
    await R.knex("monitor_tls_info").where({ monitor_id: c }).update({ info_json: "{\"valid\":true,\"certInfo\":{\"validTo\":\"\",\"daysRemaining\":\"unknown\"}}" });
    for (const query of [ "date=1&e=1", "e=2", "value=abc&e=3" ]) {
        const res = await getFromApiRouter(`/api/badge/${c}/cert-exp?${query}`);
        assert.match(res.body, /No\/Bad Cert/, query);
        assert.doesNotMatch(res.body, /NaN/, query);
    }
});

test("deleteMonitor: a monitor that no longer exists is already deleted (ok), another user's is refused", async () => {
    const { checkMonitorDeletable } = require("../../server/client");
    const mine = await insertMonitor({ name: "del-mine",
        user_id: 1 });
    const theirs = await insertMonitor({ name: "del-theirs",
        user_id: 2 });
    assert.strictEqual(await checkMonitorDeletable(1, mine), true);
    await assert.rejects(checkMonitorDeletable(1, theirs), /You do not own this monitor/);
    // Second click / second tab / concurrent delete: the row is gone, so no ownership error (one query, no race)
    await R.exec("DELETE FROM monitor WHERE id = ?", [ mine ]);
    assert.strictEqual(await checkMonitorDeletable(1, mine), false);
    assert.strictEqual(await checkMonitorDeletable(1, 987654321), false);
    // Orphaned monitor (user deleted, user_id NULL) still exists and is not the caller's
    const orphan = await insertMonitor({ name: "del-orphan",
        user_id: 1 });
    await R.exec("UPDATE monitor SET user_id = NULL WHERE id = ?", [ orphan ]);
    await assert.rejects(checkMonitorDeletable(1, orphan), /You do not own this monitor/);
});
