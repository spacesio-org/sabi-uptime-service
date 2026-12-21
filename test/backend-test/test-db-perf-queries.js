/*
 * Parity tests for the DB query optimisations (batched / projected / bounded queries).
 * Every optimised path is compared with the original per-item / SELECT * query on a real
 * in-memory SQLite database built from the real schema (knex_init_db + knex migrations).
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

const Monitor = require("../../server/model/monitor");
const Heartbeat = require("../../server/model/heartbeat");
const StatusPage = require("../../server/model/status_page");
const { GroupMonitorType } = require("../../server/monitor-types/group");
const { UptimeCalculator } = require("../../server/uptime-calculator");
const { Notification } = require("../../server/notification");
const { Proxy } = require("../../server/proxy");
const { sendHeartbeatList, sendHeartbeatListBatch } = require("../../server/client");
const { Settings } = require("../../server/settings");
const { UP, DOWN, PENDING, MAINTENANCE } = require("../../src/util");

const ROOT = path.join(__dirname, "../..");
const BASE_TIME = dayjs.utc("2024-01-01 00:00:00");

/**
 * Format a heartbeat time like the app does
 * @param {number} offsetSeconds seconds after BASE_TIME
 * @returns {string} time
 */
function t(offsetSeconds) {
    return BASE_TIME.add(offsetSeconds, "second").format("YYYY-MM-DD HH:mm:ss.SSS");
}

let knexInstance;

/**
 * Wrap R methods to count calls during fn
 * @param {string[]} names R method names
 * @param {Function} fn body
 * @param {RegExp|null} sqlFilter only count calls whose first argument (SQL) matches
 * @returns {Promise<object>} counts per method
 */
async function countCalls(names, fn, sqlFilter = null) {
    const counts = {};
    const originals = {};
    for (const name of names) {
        counts[name] = 0;
        originals[name] = R[name];
        R[name] = function (...args) {
            if (!sqlFilter || sqlFilter.test(String(args[0]))) {
                counts[name]++;
            }
            return originals[name].apply(this, args);
        };
    }
    try {
        await fn();
    } finally {
        for (const name of names) {
            R[name] = originals[name];
        }
    }
    return counts;
}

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

    await R.knex("user").insert({ id: 1,
        username: "u",
        password: "x",
        active: 1 });
    await R.knex("user").insert({ id: 2,
        username: "v",
        password: "x",
        active: 1 });
});

test.after(async () => {
    Settings.stopCacheCleaner();
    await knexInstance.destroy();
});

test("Heartbeat.getLatestRowsByMonitor equals per-monitor ORDER BY ... LIMIT queries", async () => {
    const m1 = await insertMonitor({ name: "hb1" });
    const m2 = await insertMonitor({ name: "hb2" });
    const m3 = await insertMonitor({ name: "hb3-no-beats" });

    // m1: 130 beats in time order; m2: ids not in time order (time order != id order)
    const rows = [];
    for (let i = 0; i < 130; i++) {
        rows.push({ monitor_id: m1,
            status: i % 3,
            time: t(i * 60),
            ping: i,
            msg: "m".repeat(50),
            retries: i % 2,
            down_count: i % 4 });
    }
    for (let i = 0; i < 20; i++) {
        rows.push({ monitor_id: m2,
            status: i % 4,
            time: t((20 - i) * 60),
            ping: 100 + i,
            msg: "x",
            retries: 0,
            down_count: 0 });
    }
    await R.knex("heartbeat").insert(rows);

    for (const limit of [ 1, 100 ]) {
        const batch = await Heartbeat.getLatestRowsByMonitor([ m1, String(m2), m3, m1 ], limit);
        for (const id of [ m1, m2 ]) {
            const legacy = await R.getAll("SELECT * FROM heartbeat WHERE monitor_id = ? ORDER BY time DESC LIMIT " + limit, [ id ]);
            assert.deepStrictEqual(batch.get(id), legacy, `limit ${limit}, monitor ${id}`);
        }
        assert.strictEqual(batch.has(m3), false, "missing monitor is absent");
        assert.strictEqual(batch.size, 2);
    }

    // Projection keeps monitor_id + order column + requested columns
    const projected = await Heartbeat.getLatestRowsByMonitor([ m1 ], 2, { columns: [ "status", "ping" ] });
    assert.deepStrictEqual(Object.keys(projected.get(m1)[0]).sort(), [ "id", "monitor_id", "ping", "status", "time" ]);

    // orderBy id == MAX(id)
    const byID = await Heartbeat.getLatestRowsByMonitor([ m1, m2 ], 1, { columns: [ "status" ],
        orderBy: "id" });
    for (const id of [ m1, m2 ]) {
        const legacy = await R.getRow("SELECT * FROM heartbeat WHERE id = (SELECT MAX(id) FROM heartbeat WHERE monitor_id = ?)", [ id ]);
        assert.strictEqual(byID.get(id)[0].status, legacy.status);
        assert.strictEqual(byID.get(id)[0].id, legacy.id);
    }

    // Empty input, invalid arguments
    assert.strictEqual((await Heartbeat.getLatestRowsByMonitor([], 100)).size, 0);
    await assert.rejects(Heartbeat.getLatestRowsByMonitor([ m1 ], 0));
    await assert.rejects(Heartbeat.getLatestRowsByMonitor([ m1 ], 1, { orderBy: "msg" }));
    await assert.rejects(Heartbeat.getLatestRowsByMonitor([ m1 ], 1, { columns: [ "status; DROP TABLE x" ] }));
});

test("Heartbeat.getLatestRowsByMonitor chunks more monitors than one UNION ALL statement allows", async () => {
    const ids = [];
    const beats = [];
    for (let i = 0; i < 450; i++) {
        const id = await insertMonitor({ name: "chunk" + i });
        ids.push(id);
        beats.push({ monitor_id: id,
            status: i % 2,
            time: t(i),
            ping: i,
            msg: "",
            retries: 0,
            down_count: 0 });
        beats.push({ monitor_id: id,
            status: (i + 1) % 2,
            time: t(i + 1000),
            ping: i,
            msg: "",
            retries: 0,
            down_count: 0 });
    }
    for (let i = 0; i < beats.length; i += 200) {
        await R.knex("heartbeat").insert(beats.slice(i, i + 200));
    }
    let result;
    const counts = await countCalls([ "getAll" ], async () => {
        result = await Heartbeat.getLatestRowsByMonitor(ids, 1, { columns: [ "status" ] });
    });
    assert.strictEqual(counts.getAll, 3, "200 monitors per statement");
    assert.strictEqual(result.size, 450);
    for (let i = 0; i < 450; i++) {
        assert.strictEqual(result.get(ids[i])[0].status, (i + 1) % 2);
    }
});

test("getPreviousHeartbeat / getLatestHeartbeatByTime return the same consumed fields as the full-row findOne", async () => {
    const m = await insertMonitor({ name: "prev" });
    await R.knex("heartbeat").insert([
        { monitor_id: m,
            status: DOWN,
            time: t(300),
            ping: 5,
            msg: "a",
            retries: 3,
            down_count: 2,
            important: 1 },
        // Newer id but older time: MAX(id) and ORDER BY time DESC pick different rows
        { monitor_id: m,
            status: PENDING,
            time: t(100),
            ping: 7,
            msg: "b",
            retries: 1,
            down_count: 4,
            important: 0 },
    ]);

    const fields = (bean) => ({
        id: bean.id,
        status: bean.status,
        time: bean.time,
        ping: bean.ping,
        retries: bean.retries,
        downCount: bean.downCount,
    });

    const legacyPrev = await R.findOne("heartbeat", " id = (select MAX(id) from heartbeat where monitor_id = ?)", [ m ]);
    const prev = await Monitor.getPreviousHeartbeat(m);
    assert.deepStrictEqual(fields(prev), fields(legacyPrev));
    assert.strictEqual(prev.downCount, 4);

    const legacyByTime = await R.findOne("heartbeat", " monitor_id = ? ORDER BY time DESC", [ m ]);
    const byTime = await Monitor.getLatestHeartbeatByTime(m);
    assert.deepStrictEqual(fields(byTime), fields(legacyByTime));
    assert.strictEqual(byTime.status, DOWN);

    // msg is no longer loaded
    assert.strictEqual(prev.msg, undefined);

    // No heartbeat: null, like findOne
    const empty = await insertMonitor({ name: "prev-empty" });
    assert.strictEqual(await Monitor.getPreviousHeartbeat(empty), null);
    assert.strictEqual(await Monitor.getLatestHeartbeatByTime(empty), null);
});

test("sendHeartbeatListBatch emits exactly what sendHeartbeatList emits per monitor", async () => {
    const a = await insertMonitor({ name: "login-a" });
    const b = await insertMonitor({ name: "login-b-empty" });
    const beats = [];
    for (let i = 0; i < 120; i++) {
        beats.push({ monitor_id: a,
            status: i % 2,
            time: t(i * 30),
            ping: i,
            msg: "msg" + i,
            retries: 0,
            down_count: 0,
            important: i % 5 === 0 ? 1 : 0,
            duration: i });
    }
    await R.knex("heartbeat").insert(beats);

    const fakeSocket = () => {
        const events = [];
        return { events,
            emit: (...args) => events.push(args) };
    };

    const legacySocket = fakeSocket();
    // afterLogin iterates Object keys, so IDs are strings
    for (const id of [ String(a), String(b) ]) {
        await sendHeartbeatList(legacySocket, id);
    }
    const batchSocket = fakeSocket();
    await sendHeartbeatListBatch(batchSocket, [ String(a), String(b) ]);

    assert.deepStrictEqual(batchSocket.events, legacySocket.events);
    assert.strictEqual(batchSocket.events[0][2].length, 100);
    assert.strictEqual(batchSocket.events[1][2].length, 0);

    const emptySocket = fakeSocket();
    await sendHeartbeatListBatch(emptySocket, []);
    assert.deepStrictEqual(emptySocket.events, []);
});

test("getTlsInfoJSONMap + sendCertInfo emit the same certInfo events as per-monitor findOne", async () => {
    const a = await insertMonitor({ name: "tls-a" });
    const b = await insertMonitor({ name: "tls-b-none" });
    const c = await insertMonitor({ name: "tls-c-dup" });
    await R.knex("monitor_tls_info").insert([
        { monitor_id: a,
            info_json: "{\"valid\":true}" },
        { monitor_id: c,
            info_json: "{\"first\":1}" },
        { monitor_id: c,
            info_json: "{\"second\":2}" },
    ]);

    const capture = () => {
        const events = [];
        return { events,
            to: () => ({ emit: (...args) => events.push(args) }) };
    };
    const ids = [ String(a), String(b), String(c), String(a) ];

    const legacyIO = capture();
    for (const id of ids) {
        await Monitor.sendCertInfo(legacyIO, id, 1);
    }
    const map = await Monitor.getTlsInfoJSONMap(ids);
    const batchIO = capture();
    for (const id of ids) {
        await Monitor.sendCertInfo(batchIO, id, 1, map);
    }
    assert.deepStrictEqual(batchIO.events, legacyIO.events);
    assert.strictEqual((await Monitor.getTlsInfoJSONMap([])).size, 0);
});

test("preparePreloadData (batched) equals the legacy recursive per-monitor helpers", async () => {
    const g1 = await insertMonitor({ name: "G1",
        type: "group" });
    const g2 = await insertMonitor({ name: "G2",
        type: "group",
        parent: g1 });
    const leaf = await insertMonitor({ name: "Leaf",
        parent: g2 });
    const gOff = await insertMonitor({ name: "GOff",
        type: "group",
        active: 0 });
    const offChild = await insertMonitor({ name: "OffChild",
        parent: gOff });
    const pausedLeaf = await insertMonitor({ name: "Paused",
        parent: g1,
        active: 0 });

    await R.knex("maintenance").insert({ id: 77,
        title: "mw",
        description: "",
        user_id: 1,
        strategy: "manual",
        active: 1 });
    await R.knex("monitor_maintenance").insert({ monitor_id: g2,
        maintenance_id: 77 });

    const monitors = await R.getAll("SELECT id, active, name FROM monitor WHERE id IN (?, ?, ?, ?, ?, ?) ORDER BY id", [ g1, g2, leaf, gOff, offChild, pausedLeaf ]);

    for (const maintenanceActive of [ false, true ]) {
        fakeServer.maintenanceList = maintenanceActive
            ? { 77: { isUnderMaintenance: async () => true } }
            : {};

        const preload = await Monitor.preparePreloadData(monitors);
        for (const m of monitors) {
            assert.deepStrictEqual(preload.childrenIDs.get(m.id).slice().sort(), (await Monitor.getAllChildrenIDs(m.id)).sort(), `children ${m.name}`);
            // Raw value (0 / false / true) must match too: it is serialised into the monitor list
            assert.strictEqual(preload.activeStatus.get(m.id), await Monitor.isActive(m.id, m.active), `active ${m.name}`);
            assert.strictEqual(preload.forceInactive.get(m.id), !await Monitor.isParentActive(m.id), `forceInactive ${m.name}`);
            assert.deepStrictEqual(preload.paths.get(m.id), await Monitor.getAllPath(m.id, m.name), `path ${m.name}`);
            assert.strictEqual(preload.maintenanceStatus.get(m.id), await Monitor.isUnderMaintenance(m.id), `maintenance ${m.name}`);
        }
        assert.strictEqual(preload.maintenanceStatus.get(leaf), maintenanceActive, "inherits parent maintenance");
    }
    fakeServer.maintenanceList = {};
});

test("isUnderMaintenance skips the DB when no maintenance is loaded", async () => {
    fakeServer.maintenanceList = {};
    const counts = await countCalls([ "getCol", "getRow" ], async () => {
        assert.strictEqual(await Monitor.isUnderMaintenance(1), false);
    });
    assert.deepStrictEqual(counts, { getCol: 0,
        getRow: 0 });
});

test("public status page data, RSS data and group checks match the legacy per-monitor queries", async () => {
    const [ spID ] = await R.knex("status_page").insert({ slug: "perf",
        title: "Perf",
        icon: "",
        theme: "light",
        show_tags: 1,
        show_certificate_expiry: 1 });
    const [ g1 ] = await R.knex("group").insert({ name: "Group A",
        public: 1,
        status_page_id: spID,
        weight: 1 });
    const [ g2 ] = await R.knex("group").insert({ name: "Group B",
        public: 1,
        status_page_id: spID,
        weight: 2 });

    const up = await insertMonitor({ name: "up",
        url: "https://up.example.com" });
    const down = await insertMonitor({ name: "down",
        type: "keyword",
        url: "https://down.example.com" });
    const plain = await insertMonitor({ name: "plain",
        type: "ping",
        url: null });
    const noBeat = await insertMonitor({ name: "nobeat" });

    await R.knex("monitor_group").insert([
        { monitor_id: up,
            group_id: g1,
            weight: 2,
            send_url: 0 },
        { monitor_id: down,
            group_id: g1,
            weight: 1,
            send_url: 1,
            custom_url: "https://custom" },
        { monitor_id: plain,
            group_id: g2,
            weight: 1,
            send_url: 0 },
        { monitor_id: noBeat,
            group_id: g2,
            weight: 2,
            send_url: 0 },
        // Same monitor in two groups (duplicate id)
        { monitor_id: up,
            group_id: g2,
            weight: 3,
            send_url: 0 },
    ]);
    const [ tagA ] = await R.knex("tag").insert({ name: "b-tag",
        color: "#fff" });
    const [ tagB ] = await R.knex("tag").insert({ name: "a-tag",
        color: "#000" });
    await R.knex("monitor_tag").insert([
        { monitor_id: up,
            tag_id: tagA,
            value: "1" },
        { monitor_id: up,
            tag_id: tagB,
            value: "" },
        { monitor_id: plain,
            tag_id: tagA,
            value: "x" },
    ]);
    await R.knex("monitor_tls_info").insert({ monitor_id: up,
        info_json: JSON.stringify({ valid: true,
            certInfo: { daysRemaining: 12 } }) });

    await R.knex("heartbeat").insert([
        { monitor_id: up,
            status: UP,
            time: t(10),
            ping: 1,
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: up,
            status: UP,
            time: t(20),
            ping: 2,
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: down,
            status: UP,
            time: t(10),
            ping: 3,
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: down,
            status: DOWN,
            time: t(30),
            ping: null,
            msg: "boom",
            retries: 2,
            down_count: 1 },
        { monitor_id: plain,
            status: MAINTENANCE,
            time: t(5),
            ping: null,
            msg: "",
            retries: 0,
            down_count: 0 },
    ]);

    const statusPage = await R.findOne("status_page", " id = ? ", [ spID ]);

    // Legacy getStatusPageData group list: SELECT monitor.* + per-monitor tags / cert queries
    const groups = await R.find("group", " public = 1 AND status_page_id = ? ORDER BY weight ", [ spID ]);
    const legacyGroupList = [];
    for (const group of groups) {
        const beans = R.convertToBeans("monitor", await R.getAll(`
            SELECT monitor.*, monitor_group.send_url, monitor_group.custom_url FROM monitor, monitor_group
            WHERE monitor.id = monitor_group.monitor_id AND group_id = ? ORDER BY monitor_group.weight
        `, [ group.id ]));
        const monitorList = [];
        for (const bean of beans) {
            monitorList.push(await bean.toPublicJSON(true, true));
        }
        legacyGroupList.push({ id: group.id,
            name: group.name,
            weight: group.weight,
            monitorList });
    }

    const data = await StatusPage.getStatusPageData(statusPage);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(data.publicGroupList)), JSON.parse(JSON.stringify(legacyGroupList)));

    // Legacy RSS heartbeats: per-monitor findOne ORDER BY time DESC
    const legacyHeartbeats = [];
    for (const group of legacyGroupList) {
        for (const monitor of group.monitorList) {
            const heartbeat = await R.findOne("heartbeat", "monitor_id = ? ORDER BY time DESC", [ monitor.id ]);
            if (heartbeat) {
                legacyHeartbeats.push({ ...monitor,
                    status: heartbeat.status,
                    time: heartbeat.time });
            }
        }
    }
    const legacyDescription = StatusPage.getStatusDescription(StatusPage.overallStatus(legacyHeartbeats));
    const rss = await StatusPage.getRSSPageData(statusPage);
    assert.strictEqual(rss.statusDescription, legacyDescription);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(rss.heartbeats)), JSON.parse(JSON.stringify(legacyHeartbeats.filter(h => h.status === DOWN))));

    // preparePublicPreloadData equals getTags / getCertExpiry, incl. duplicates and missing ids
    const monitorBeans = [ up, down, plain, noBeat, up, 999999 ].map(id => R.convertToBean("monitor", { id }));
    const preload = await Monitor.preparePublicPreloadData(monitorBeans, true, true);
    for (const bean of monitorBeans) {
        assert.deepStrictEqual(preload.tags.get(bean.id), await bean.getTags());
        assert.deepStrictEqual(preload.certExpiry.get(bean.id), await bean.getCertExpiry(bean.id));
    }
    const emptyPreload = await Monitor.preparePublicPreloadData([], true, true);
    assert.strictEqual(emptyPreload.tags.size + emptyPreload.certExpiry.size, 0);

    // Group monitor check: batched child status equals legacy getPreviousHeartbeat loop
    const parent = await insertMonitor({ name: "grp",
        type: "group" });
    const children = [
        await insertMonitor({ name: "c-up",
            parent }),
        await insertMonitor({ name: "c-pending",
            parent }),
        await insertMonitor({ name: "c-inactive-down",
            parent,
            active: 0 }),
    ];
    await R.knex("heartbeat").insert([
        { monitor_id: children[0],
            status: UP,
            time: t(1),
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: children[1],
            status: DOWN,
            time: t(2),
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: children[1],
            status: PENDING,
            time: t(1),
            msg: "",
            retries: 0,
            down_count: 0 },
        { monitor_id: children[2],
            status: DOWN,
            time: t(1),
            msg: "",
            retries: 0,
            down_count: 0 },
    ]);
    const legacyGroupStatus = async () => {
        let status = UP;
        for (const child of await Monitor.getChildren(parent)) {
            if (!child.active) {
                continue;
            }
            const lastBeat = await Monitor.getPreviousHeartbeat(child.id);
            if (!lastBeat) {
                status = PENDING;
            } else if (status === UP && (lastBeat.status === PENDING || lastBeat.status === DOWN)) {
                status = lastBeat.status;
            } else if (status === PENDING && lastBeat.status === DOWN) {
                status = lastBeat.status;
            }
        }
        return status;
    };
    const heartbeat = {};
    await new GroupMonitorType().check({ id: parent }, heartbeat, null);
    assert.strictEqual(heartbeat.status, await legacyGroupStatus());
    assert.strictEqual(heartbeat.status, PENDING, "MAX(id) row of c-pending is PENDING");

    // Child without heartbeats -> PENDING
    await insertMonitor({ name: "c-new",
        parent });
    const heartbeat2 = {};
    await new GroupMonitorType().check({ id: parent }, heartbeat2, null);
    assert.strictEqual(heartbeat2.status, await legacyGroupStatus());
});

test("UptimeCalculator.init (projected, parallel) builds the same data as the legacy R.find loading", async () => {
    const m = await insertMonitor({ name: "calc" });
    UptimeCalculator.currentDate = dayjs.utc("2024-03-01 12:00:00");
    const now = UptimeCalculator.currentDate;
    const minuteKey = now.subtract(10, "minute").startOf("minute").unix();
    const hourKey = now.subtract(5, "hour").startOf("hour").unix();
    const dayKey = now.subtract(3, "day").startOf("day").unix();
    await R.knex("stat_minutely").insert({ monitor_id: m,
        timestamp: minuteKey,
        up: 3,
        down: 1,
        ping: 10.5,
        ping_min: 4,
        ping_max: 20,
        extras: JSON.stringify({ maintenance: 2 }) });
    await R.knex("stat_hourly").insert({ monitor_id: m,
        timestamp: hourKey,
        up: 30,
        down: 2,
        ping: 11,
        ping_min: 3,
        ping_max: 30 });
    await R.knex("stat_daily").insert({ monitor_id: m,
        timestamp: dayKey,
        up: 300,
        down: 20,
        ping: 12,
        ping_min: 2,
        ping_max: 40 });

    const calc = new UptimeCalculator();
    await calc.init(m);

    const legacy = async (table) => {
        const beans = await R.find(table, " monitor_id = ? ORDER BY timestamp", [ m ]);
        return beans.map(bean => {
            const data = { up: bean.up,
                down: bean.down,
                avgPing: bean.ping,
                minPing: bean.pingMin,
                maxPing: bean.pingMax };
            if (bean.extras != null) {
                Object.assign(data, JSON.parse(bean.extras));
            }
            return [ bean.timestamp, data ];
        });
    };
    assert.deepStrictEqual({ ...calc.minutelyUptimeDataList[minuteKey] }, Object.fromEntries(await legacy("stat_minutely"))[minuteKey]);
    assert.deepStrictEqual({ ...calc.hourlyUptimeDataList[hourKey] }, Object.fromEntries(await legacy("stat_hourly"))[hourKey]);
    assert.deepStrictEqual({ ...calc.dailyUptimeDataList[dayKey] }, Object.fromEntries(await legacy("stat_daily"))[dayKey]);
    UptimeCalculator.currentDate = null;
});

test("UptimeCalculator.update runs the stat cleanup DELETEs once per bucket, not on every beat", async () => {
    const m = await insertMonitor({ name: "cleanup" });
    UptimeCalculator.currentDate = dayjs.utc("2024-03-01 12:00:05");
    const calc = new UptimeCalculator();
    await calc.init(m);

    const savedEnv = process.env.TEST_BACKEND;
    const deletes = [];
    const originalExec = R.exec;
    R.exec = function (sql, ...args) {
        if (/^DELETE/i.test(sql.trim())) {
            deletes.push(sql.trim().split(" ")[2]);
        }
        return originalExec.call(this, sql, ...args);
    };
    try {
        delete process.env.TEST_BACKEND;
        await calc.update(UP, 10);
        UptimeCalculator.currentDate = dayjs.utc("2024-03-01 12:00:35");
        await calc.update(UP, 10);
        assert.deepStrictEqual(deletes, [ "stat_minutely", "stat_hourly" ], "second beat in the same minute: no DELETE");
        UptimeCalculator.currentDate = dayjs.utc("2024-03-01 12:01:05");
        await calc.update(UP, 10);
        assert.deepStrictEqual(deletes, [ "stat_minutely", "stat_hourly", "stat_minutely" ], "new minute: minutely cleanup only");
    } finally {
        process.env.TEST_BACKEND = savedEnv;
        R.exec = originalExec;
        UptimeCalculator.currentDate = null;
    }
    const stored = await R.getRow("SELECT up FROM stat_minutely WHERE monitor_id = ? ORDER BY timestamp DESC", [ m ]);
    assert.strictEqual(stored.up, 1);
});

test("updateTlsInfo re-reads the row every beat and skips no-op writes", async () => {
    const id = await insertMonitor({ name: "tls-write" });
    const monitor = await R.findOne("monitor", " id = ? ", [ id ]);
    const cert = (fp) => ({ valid: true,
        certInfo: { fingerprint256: fp,
            daysRemaining: 30 } });
    await R.knex("notification_sent_history").insert({ type: "certificate",
        monitor_id: id,
        days: 7 });

    let counts = await countCalls([ "findOne", "store", "exec" ], async () => {
        await monitor.updateTlsInfo(cert("A"));
        await monitor.updateTlsInfo(cert("A"));
        await monitor.updateTlsInfo(cert("A"));
    });
    assert.deepStrictEqual(counts, { findOne: 3,
        store: 1,
        exec: 0 });

    // Certificate change: stored, sent history reset (same as before)
    counts = await countCalls([ "findOne", "store", "exec" ], async () => {
        await monitor.updateTlsInfo(cert("B"));
    });
    assert.deepStrictEqual(counts, { findOne: 1,
        store: 1,
        exec: 1 });
    const rows = await R.getAll("SELECT info_json FROM monitor_tls_info WHERE monitor_id = ?", [ id ]);
    assert.deepStrictEqual(rows, [{ info_json: JSON.stringify(cert("B")) }]);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM notification_sent_history WHERE monitor_id = ?", [ id ]), 0);

    // Row deleted outside the monitor: recreated on the next beat
    await R.exec("DELETE FROM monitor_tls_info WHERE monitor_id = ?", [ id ]);
    await monitor.updateTlsInfo(cert("B"));
    assert.strictEqual(await R.getCell("SELECT info_json FROM monitor_tls_info WHERE monitor_id = ?", [ id ]), JSON.stringify(cert("B")));
});

test("checkCertExpiryNotifications sends the same notifications with one sent-history query", async () => {
    await R.knex("setting").insert({ key: "tlsExpiryNotifyDays",
        value: JSON.stringify([ 7, 14, 21 ]),
        type: "general" });
    const [ notificationID ] = await R.knex("notification").insert({ name: "n1",
        config: JSON.stringify({ type: "dummy" }),
        active: 1,
        user_id: 1,
        is_default: 0 });

    const chain = {
        certInfo: {
            subject: { CN: "leaf" },
            certType: "server",
            fingerprint256: "leaf-fp",
            daysRemaining: 10,
            issuerCertificate: {
                subject: { CN: "intermediate" },
                certType: "intermediate CA",
                fingerprint256: "int-fp",
                daysRemaining: 5,
                issuerCertificate: null,
            },
        },
    };

    const sent = [];
    const originalSend = Notification.send;
    Notification.send = async (config, msg) => {
        sent.push(msg);
        return "ok";
    };

    // The "already sent" checks only (the re-check right before each send, `WHERE monitor_id = ? AND type = ?`,
    // guards overlapping checks and is not counted here)
    const sentCheckSQL = /notification_sent_history WHERE type = \? AND monitor_id = \?( AND days <= \?)?$/;
    const runScenario = async (name, useBatch, existingDays) => {
        const id = await insertMonitor({ name });
        await R.knex("monitor_notification").insert({ monitor_id: id,
            notification_id: notificationID });
        for (const days of existingDays) {
            await R.knex("notification_sent_history").insert({ type: "certificate",
                monitor_id: id,
                days });
        }
        const monitor = await R.findOne("monitor", " id = ? ", [ id ]);
        sent.length = 0;
        let counts;
        if (useBatch) {
            counts = await countCalls([ "getRow", "getCol" ], () => monitor.checkCertExpiryNotifications(chain), sentCheckSQL);
        } else {
            // Legacy behaviour: one existence query per target-days / certificate combination
            const notificationList = await Monitor.getNotificationList(monitor);
            counts = await countCalls([ "getRow", "getCol" ], async () => {
                for (const targetDays of [ 7, 14, 21 ]) {
                    let certInfo = chain.certInfo;
                    while (certInfo) {
                        if (certInfo.daysRemaining <= targetDays) {
                            await monitor.sendCertNotificationByTargetDays(certInfo.subject.CN, certInfo.certType, certInfo.daysRemaining, targetDays, notificationList);
                        }
                        certInfo = certInfo.issuerCertificate;
                    }
                }
            }, sentCheckSQL);
        }
        const history = await R.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = ? ORDER BY id", [ id ]);
        return { sent: sent.map(msg => msg.replace(name, "")),
            history,
            counts };
    };

    try {
        for (const existing of [[], [ 14 ], [ 21 ], [ 7 ]]) {
            const legacy = await runScenario("legacy" + existing.join(), false, existing);
            const batched = await runScenario("batch" + existing.join(), true, existing);
            assert.deepStrictEqual(batched.sent, legacy.sent, `sent, existing ${existing}`);
            assert.deepStrictEqual(batched.history, legacy.history, `history, existing ${existing}`);
            assert.strictEqual(batched.counts.getRow, 0);
            assert.strictEqual(batched.counts.getCol, 1);
            assert.strictEqual(legacy.counts.getRow, 5);
        }
    } finally {
        Notification.send = originalSend;
    }
});

test("getNotificationList returns the consumed columns of the linked notifications", async () => {
    const id = await insertMonitor({ name: "notif-list" });
    const [ n1 ] = await R.knex("notification").insert({ name: "first",
        config: "{\"a\":1}",
        active: 1,
        user_id: 1,
        is_default: 1 });
    await R.knex("monitor_notification").insert({ monitor_id: id,
        notification_id: n1 });
    const list = await Monitor.getNotificationList({ id });
    assert.deepStrictEqual(list, [{ id: n1,
        name: "first",
        config: "{\"a\":1}" }]);
    assert.deepStrictEqual(await Monitor.getNotificationList({ id: 987654 }), []);
});

test("Notification apply-to-every-monitor and Proxy apply-to-every-monitor keep the same end state", async () => {
    // Fresh user so other tests' monitors do not interfere
    await R.knex("user").insert({ id: 3,
        username: "w",
        password: "x",
        active: 1 });
    const a = await insertMonitor({ name: "apply-a",
        user_id: 3 });
    const b = await insertMonitor({ name: "apply-b",
        user_id: 3 });
    const c = await insertMonitor({ name: "apply-c",
        user_id: 3 });
    const other = await insertMonitor({ name: "apply-other-user",
        user_id: 2 });
    const [ existing ] = await R.knex("notification").insert({ name: "existing",
        config: "{}",
        active: 1,
        user_id: 3,
        is_default: 0 });
    await R.knex("monitor_notification").insert({ monitor_id: b,
        notification_id: existing });

    await Notification.save({ name: "existing",
        applyExisting: true }, existing, 3);
    const links = await R.getAll("SELECT monitor_id FROM monitor_notification WHERE notification_id = ? ORDER BY monitor_id", [ existing ]);
    assert.deepStrictEqual(links.map(row => row.monitor_id), [ a, b, c ], "every monitor once, no duplicates, other users untouched");

    // Run again: nothing new
    await Notification.save({ name: "existing",
        applyExisting: true }, existing, 3);
    assert.strictEqual(await R.getCell("SELECT COUNT(*) FROM monitor_notification WHERE notification_id = ?", [ existing ]), 3);

    const [ oldProxy ] = await R.knex("proxy").insert({ user_id: 3,
        protocol: "http",
        host: "old",
        port: 1,
        auth: 0,
        active: 1,
        default: 0 });
    await R.knex("monitor").where("id", a).update({ proxy_id: oldProxy });
    const bean = await Proxy.save({ protocol: "http",
        host: "new",
        port: 2,
        auth: false,
        applyExisting: true }, null, 3);
    const proxyIDs = await R.getAll("SELECT id, proxy_id FROM monitor WHERE id IN (?, ?, ?, ?) ORDER BY id", [ a, b, c, other ]);
    assert.deepStrictEqual(proxyIDs.map(row => row.proxy_id), [ bean.id, bean.id, bean.id, null ]);
});

test("sendNotification: a failing preload is logged and does not abort the heartbeat", async () => {
    const id = await insertMonitor({ name: "notify-fail" });
    const [ n ] = await R.knex("notification").insert({ name: "n-fail",
        config: "{}",
        active: 1,
        user_id: 1,
        is_default: 0 });
    await R.knex("monitor_notification").insert({ monitor_id: id,
        notification_id: n });
    const monitor = await R.findOne("monitor", " id = ? ", [ id ]);
    const bean = R.dispense("heartbeat");
    bean.status = DOWN;
    bean.msg = "down";
    bean.time = t(0);

    const originalPreload = Monitor.preparePreloadData;
    const originalSend = Notification.send;
    let sends = 0;
    Monitor.preparePreloadData = async () => {
        throw new Error("SQLITE_BUSY");
    };
    Notification.send = async () => {
        sends++;
    };
    try {
        await Monitor.sendNotification(false, monitor, bean);
        assert.strictEqual(sends, 0);
    } finally {
        Monitor.preparePreloadData = originalPreload;
        Notification.send = originalSend;
    }
});

test("preparePublicPreloadData chunks large ID lists and picks the lowest-id TLS row", async () => {
    const ids = [];
    for (let i = 0; i < 600; i++) {
        ids.push(1000000 + i);
    }
    const real = await insertMonitor({ name: "chunk-tls" });
    ids.push(real);
    await R.knex("monitor_tls_info").insert([
        { monitor_id: real,
            info_json: JSON.stringify({ valid: true,
                certInfo: { daysRemaining: 3 } }) },
        { monitor_id: real,
            info_json: JSON.stringify({ valid: true,
                certInfo: { daysRemaining: 99 } }) },
    ]);
    let preload;
    const counts = await countCalls([ "getAll" ], async () => {
        preload = await Monitor.preparePublicPreloadData(ids.map(id => ({ id })), true, true);
    });
    assert.strictEqual(counts.getAll, 4, "2 chunks x (tags + tls)");
    assert.strictEqual(preload.tags.size, 601);
    const bean = R.convertToBean("monitor", { id: real });
    assert.deepStrictEqual(preload.certExpiry.get(real), await bean.getCertExpiry(real));
    assert.strictEqual(preload.certExpiry.get(real).certExpiryDaysRemaining, 3);
});

test("updateTlsInfo: a late write from the replaced monitor instance is corrected by the live instance's next beat", async () => {
    // restartMonitor (editMonitor) replaces the instance while its in-flight beat may still finish
    const id = await insertMonitor({ name: "tls-restart" });
    const oldInstance = await R.findOne("monitor", " id = ? ", [ id ]);
    const newInstance = await R.findOne("monitor", " id = ? ", [ id ]);
    const certFor = (fp) => ({ valid: true,
        certInfo: { fingerprint256: fp,
            daysRemaining: 30 } });

    await newInstance.updateTlsInfo(certFor("new-url"));
    await oldInstance.updateTlsInfo(certFor("old-url")); // late write from the stopped instance
    await newInstance.updateTlsInfo(certFor("new-url")); // live instance's next beat

    const stored = await R.getCol("SELECT info_json FROM monitor_tls_info WHERE monitor_id = ? ORDER BY id", [ id ]);
    assert.deepStrictEqual(stored, [ JSON.stringify(certFor("new-url")) ]);
});

test("preparePreloadData for one monitor matches the batched result without reading the whole monitor table", async () => {
    const g = await insertMonitor({ name: "single-G",
        type: "group",
        active: 0 });
    const child = await insertMonitor({ name: "single-child",
        type: "group",
        parent: g });
    const leaf = await insertMonitor({ name: "single-leaf",
        parent: child });
    const monitors = await R.getAll("SELECT id, active, name FROM monitor WHERE id IN (?, ?, ?) ORDER BY id", [ g, child, leaf ]);

    await R.knex("maintenance").insert({ id: 78,
        title: "mw2",
        description: "",
        user_id: 1,
        strategy: "manual",
        active: 1 });
    await R.knex("monitor_maintenance").insert({ monitor_id: g,
        maintenance_id: 78 });
    fakeServer.maintenanceList = { 78: { isUnderMaintenance: async () => true } };
    try {
        const batched = await Monitor.preparePreloadData(monitors);
        for (const m of monitors) {
            let single;
            const counts = await countCalls([ "getAll" ], async () => {
                single = await Monitor.preparePreloadData([ m ]);
            }, /FROM monitor ORDER BY id|FROM monitor_maintenance"?\s*$/);
            assert.strictEqual(counts.getAll, 0, "no full-table hierarchy / maintenance read");
            for (const key of [ "maintenanceStatus", "activeStatus", "forceInactive", "paths", "notifications", "tags" ]) {
                assert.deepStrictEqual(single[key].get(m.id), batched[key].get(m.id), `${key} ${m.name}`);
            }
            assert.deepStrictEqual(single.childrenIDs.get(m.id).slice().sort(), batched.childrenIDs.get(m.id).slice().sort());
        }
    } finally {
        fakeServer.maintenanceList = {};
    }
});

test("preparePreloadData for one monitor terminates on a parent cycle and matches the batched result", async () => {
    const a = await insertMonitor({ name: "cycle-a",
        type: "group" });
    const b = await insertMonitor({ name: "cycle-b",
        type: "group",
        parent: a });
    const c = await insertMonitor({ name: "cycle-c",
        parent: b });
    await R.knex("monitor").where("id", a).update({ parent: b }); // a <-> b cycle
    const monitors = await R.getAll("SELECT id, active, name FROM monitor WHERE id IN (?, ?, ?) ORDER BY id", [ a, b, c ]);

    try {
        const batched = await Monitor.preparePreloadData(monitors);
        // A monitor is never its own child / ancestor
        assert.deepStrictEqual(batched.paths.get(a), [ "cycle-b", "cycle-a" ]);
        assert.deepStrictEqual(batched.childrenIDs.get(a).slice().sort(), [ b, c ].sort());
        assert.deepStrictEqual(batched.paths.get(c), [ "cycle-a", "cycle-b", "cycle-c" ]);
        for (const m of monitors) {
            const single = await Monitor.preparePreloadData([ m ]);
            for (const key of [ "maintenanceStatus", "activeStatus", "forceInactive", "paths" ]) {
                assert.deepStrictEqual(single[key].get(m.id), batched[key].get(m.id), `${key} ${m.name}`);
            }
            assert.deepStrictEqual(single.childrenIDs.get(m.id).slice().sort(), batched.childrenIDs.get(m.id).slice().sort());
        }
    } finally {
        // Do not leave a cycle behind for the recursive helpers used by other tests
        await R.knex("monitor").whereIn("id", [ a, b, c ]).update({ parent: null });
    }
});

test("preparePublicPreloadData: malformed TLS info only matters where getCertExpiry would read it", async () => {
    const tcp = await insertMonitor({ name: "bad-tls-tcp",
        type: "port",
        url: null });
    await R.knex("monitor_tls_info").insert({ monitor_id: tcp,
        info_json: "" });
    const preload = await Monitor.preparePublicPreloadData([{ id: tcp }], false, true);
    // Malformed info is now "no valid certificate" in both getCertExpiry() and the preload (round 4 fix)
    assert.deepStrictEqual(preload.certExpiry.get(tcp), { certExpiryDaysRemaining: "",
        validCert: false });
    const bean = await R.findOne("monitor", " id = ? ", [ tcp ]);
    const json = await bean.toPublicJSON(false, true, preload);
    assert.strictEqual(json.certExpiryDaysRemaining, undefined, "non-https monitor: no cert info, no parse error");
});
