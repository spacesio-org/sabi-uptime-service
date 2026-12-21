/*
 * For Client Socket
 */
const { TimeLogger, log } = require("../src/util");
const { R } = require("redbean-node");
const { UptimeKumaServer } = require("./uptime-kuma-server");
const server = UptimeKumaServer.getInstance();
const io = server.io;
const { setting } = require("./util-server");
const checkVersion = require("./check-version");
const Database = require("./database");
const Heartbeat = require("./model/heartbeat");

/**
 * Send list of notification providers to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Bean[]>} List of notifications
 */
async function sendNotificationList(socket) {
    const timeLogger = new TimeLogger();

    let result = [];
    let list = await R.find("notification", " user_id = ? ", [
        socket.userID,
    ]);

    for (let bean of list) {
        let notificationObject = bean.export();
        notificationObject.isDefault = (notificationObject.isDefault === 1);
        notificationObject.active = (notificationObject.active === 1);
        result.push(notificationObject);
    }

    io.to(socket.userID).emit("notificationList", result);

    timeLogger.print("Send Notification List");

    return list;
}

/**
 * Send Heartbeat History list to socket
 * @param {Socket} socket Socket.io instance
 * @param {number} monitorID ID of monitor to send heartbeat history
 * @param {boolean} toUser  True = send to all browsers with the same user id, False = send to the current browser only
 * @param {boolean} overwrite Overwrite client-side's heartbeat list
 * @returns {Promise<void>}
 */
async function sendHeartbeatList(socket, monitorID, toUser = false, overwrite = false) {
    let list = await R.getAll(`
        SELECT * FROM heartbeat
        WHERE monitor_id = ?
        ORDER BY time DESC, id DESC
        LIMIT 100
    `, [
        monitorID,
    ]);

    let result = list.reverse();

    if (toUser) {
        io.to(socket.userID).emit("heartbeatList", monitorID, result, overwrite);
    } else {
        socket.emit("heartbeatList", monitorID, result, overwrite);
    }
}

/**
 * Send the heartbeat history of several monitors to the current browser.
 * Emits what sendHeartbeatList(socket, monitorID) emits for each monitor (same rows, same order; ties on time by id),
 * but loads them in one bounded round trip per chunk of monitors instead of one query per monitor.
 * @param {Socket} socket Socket.io instance
 * @param {Array<number|string>} monitorIDList IDs of monitors to send heartbeat history for
 * @returns {Promise<void>}
 */
async function sendHeartbeatListBatch(socket, monitorIDList) {
    if (monitorIDList.length === 0) {
        return;
    }

    // All columns: the rows are sent to the client as-is.
    // Emitted chunk by chunk so the first monitors' history does not wait for the last chunk.
    // A failing chunk falls back to the per-monitor query for each of its monitors, so only monitors whose own
    // query fails miss their list (like the former per-monitor sends); the first error is rethrown at the end.
    const CHUNK_SIZE = 200;
    let firstError = null;
    for (let i = 0; i < monitorIDList.length; i += CHUNK_SIZE) {
        const chunk = monitorIDList.slice(i, i + CHUNK_SIZE);
        let latestRows;
        try {
            latestRows = await Heartbeat.getLatestRowsByMonitor(chunk, 100);
        } catch (e) {
            log.error("client", "Cannot load heartbeat list in batch, falling back to per monitor: " + e.message);
            for (const monitorID of chunk) {
                try {
                    await sendHeartbeatList(socket, monitorID);
                } catch (perMonitorError) {
                    log.error("client", `Cannot load heartbeat list of monitor ${monitorID}: ${perMonitorError.message}`);
                    firstError = firstError || perMonitorError;
                }
            }
            continue;
        }

        for (const monitorID of chunk) {
            const result = (latestRows.get(Number(monitorID)) || []).slice().reverse();
            socket.emit("heartbeatList", monitorID, result, false);
        }
    }
    if (firstError) {
        throw firstError;
    }
}

/**
 * Important Heart beat list (aka event list)
 * @param {Socket} socket Socket.io instance
 * @param {number} monitorID ID of monitor to send heartbeat history
 * @param {boolean} toUser  True = send to all browsers with the same user id, False = send to the current browser only
 * @param {boolean} overwrite Overwrite client-side's heartbeat list
 * @returns {Promise<void>}
 */
async function sendImportantHeartbeatList(socket, monitorID, toUser = false, overwrite = false) {
    const timeLogger = new TimeLogger();

    let list = await R.find("heartbeat", `
        monitor_id = ?
        AND important = 1
        ORDER BY time DESC
        LIMIT 500
    `, [
        monitorID,
    ]);

    timeLogger.print(`[Monitor: ${monitorID}] sendImportantHeartbeatList`);

    if (toUser) {
        io.to(socket.userID).emit("importantHeartbeatList", monitorID, list, overwrite);
    } else {
        socket.emit("importantHeartbeatList", monitorID, list, overwrite);
    }

}

/**
 * Throw unless the monitor belongs to the user
 * @param {number} userID ID of the logged-in user
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 * @throws {Error} When the user does not own the monitor (or it does not exist)
 */
async function checkMonitorOwner(userID, monitorID) {
    const row = await R.getRow("SELECT id FROM monitor WHERE id = ? AND user_id = ?", [
        monitorID,
        userID,
    ]);
    if (!row) {
        throw new Error("You do not own this monitor.");
    }
}

/**
 * Ownership check for deleting a monitor in one query: a monitor that no longer exists (double click, second tab,
 * a concurrent delete) counts as already deleted, another user's monitor is refused
 * @param {number} userID ID of the logged-in user
 * @param {number} monitorID Monitor ID
 * @returns {Promise<boolean>} True when the monitor exists (and is the user's), false when it is already gone
 * @throws {Error} When the monitor belongs to another user
 */
async function checkMonitorDeletable(userID, monitorID) {
    const row = await R.getRow("SELECT user_id FROM monitor WHERE id = ?", [ monitorID ]);
    if (!row) {
        return false;
    }
    // An orphaned monitor (user_id NULL after its user was deleted) is not the caller's either
    if (row.user_id === null || Number(row.user_id) !== Number(userID)) {
        throw new Error("You do not own this monitor.");
    }
    return true;
}

/**
 * Clear the events (important flag and message) of a monitor owned by the user
 * @param {number} userID ID of the logged-in user
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 */
async function clearEvents(userID, monitorID) {
    await checkMonitorOwner(userID, monitorID);
    await R.exec("UPDATE heartbeat SET msg = ?, important = ? WHERE monitor_id = ? ", [
        "",
        "0",
        monitorID,
    ]);
}

/**
 * Delete all heartbeats of a monitor owned by the user
 * @param {number} userID ID of the logged-in user
 * @param {number} monitorID Monitor ID
 * @returns {Promise<void>}
 */
async function clearHeartbeats(userID, monitorID) {
    await checkMonitorOwner(userID, monitorID);
    await R.exec("DELETE FROM heartbeat WHERE monitor_id = ?", [
        monitorID
    ]);
}

/**
 * SQL condition limiting heartbeat rows to monitors owned by a user.
 * Every user-facing heartbeat read must include it so a user can never read another user's heartbeats.
 */
const OWNED_MONITOR_CONDITION = "monitor_id IN (SELECT id FROM monitor WHERE user_id = ?)";

/**
 * Delete the heartbeats and uptime statistics of every monitor owned by the user, and drop their
 * in-memory uptime calculators so they reload the (now empty) statistics
 * @param {number} userID ID of the logged-in user
 * @returns {Promise<void>}
 */
async function clearStatistics(userID) {
    const monitorIDs = await R.getCol("SELECT id FROM monitor WHERE user_id = ?", [ userID ]);
    for (const table of [ "heartbeat", "stat_daily", "stat_hourly", "stat_minutely" ]) {
        await R.exec(`DELETE FROM ${table} WHERE ${OWNED_MONITOR_CONDITION}`, [ userID ]);
    }
    const { UptimeCalculator } = require("./uptime-calculator");
    for (const monitorID of monitorIDs) {
        await UptimeCalculator.remove(monitorID);
    }
}

/**
 * Count important heartbeats (events) of one monitor, or of all monitors, owned by the user.
 * A monitor the user does not own counts as having no events.
 * @param {number} userID ID of the logged-in user
 * @param {number|null} monitorID Monitor ID, or null for all of the user's monitors
 * @returns {Promise<number>} Count
 */
async function getImportantHeartbeatListCount(userID, monitorID) {
    if (monitorID == null) {
        return await R.count("heartbeat", `important = 1 AND ${OWNED_MONITOR_CONDITION}`, [
            userID,
        ]);
    }
    return await R.count("heartbeat", `monitor_id = ? AND important = 1 AND ${OWNED_MONITOR_CONDITION}`, [
        monitorID,
        userID,
    ]);
}

/**
 * One page of important heartbeats (events) of one monitor, or of all monitors, owned by the user,
 * newest first. A monitor the user does not own has no events.
 * @param {number} userID ID of the logged-in user
 * @param {number|null} monitorID Monitor ID, or null for all of the user's monitors
 * @param {number} offset Rows to skip
 * @param {number} count Page size
 * @returns {Promise<Bean[]>} Heartbeat beans
 */
async function getImportantHeartbeatListPaged(userID, monitorID, offset, count) {
    if (monitorID == null) {
        return await R.find("heartbeat", `
            important = 1
            AND ${OWNED_MONITOR_CONDITION}
            ORDER BY time DESC
            LIMIT ?
            OFFSET ?
        `, [
            userID,
            count,
            offset,
        ]);
    }
    return await R.find("heartbeat", `
        monitor_id = ?
        AND important = 1
        AND ${OWNED_MONITOR_CONDITION}
        ORDER BY time DESC
        LIMIT ?
        OFFSET ?
    `, [
        monitorID,
        userID,
        count,
        offset,
    ]);
}

/**
 * Heartbeats of a monitor owned by the user within the last `period` hours, oldest first.
 * A monitor the user does not own has no heartbeats.
 * @param {number} userID ID of the logged-in user
 * @param {number} monitorID Monitor ID
 * @param {number} period Period in hours
 * @returns {Promise<object[]>} Heartbeat rows
 */
async function getMonitorBeats(userID, monitorID, period) {
    if (period == null) {
        throw new Error("Invalid period.");
    }

    const sqlHourOffset = Database.sqlHourOffset();

    return await R.getAll(`
        SELECT *
        FROM heartbeat
        WHERE monitor_id = ?
          AND ${OWNED_MONITOR_CONDITION}
          AND time > ${sqlHourOffset}
        ORDER BY time ASC
    `, [
        monitorID,
        userID,
        -period,
    ]);
}

/**
 * Emit proxy list to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Bean[]>} List of proxies
 */
async function sendProxyList(socket) {
    const timeLogger = new TimeLogger();

    const list = await R.find("proxy", " user_id = ? ", [ socket.userID ]);
    io.to(socket.userID).emit("proxyList", list.map(bean => bean.export()));

    timeLogger.print("Send Proxy List");

    return list;
}

/**
 * Emit API key list to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<void>}
 */
async function sendAPIKeyList(socket) {
    const timeLogger = new TimeLogger();

    let result = [];
    const list = await R.find(
        "api_key",
        "user_id=?",
        [ socket.userID ],
    );

    for (let bean of list) {
        result.push(bean.toPublicJSON());
    }

    io.to(socket.userID).emit("apiKeyList", result);
    timeLogger.print("Sent API Key List");

    return list;
}

/**
 * Emits the version information to the client.
 * @param {Socket} socket Socket.io socket instance
 * @param {boolean} hideVersion Should we hide the version information in the response?
 * @returns {Promise<void>}
 */
async function sendInfo(socket, hideVersion = false) {
    let version;
    let latestVersion;
    let isContainer;
    let dbType;

    if (!hideVersion) {
        version = checkVersion.version;
        latestVersion = checkVersion.latestVersion;
        isContainer = (process.env.UPTIME_KUMA_IS_CONTAINER === "1");
        dbType = Database.dbConfig.type;
    }

    socket.emit("info", {
        version,
        latestVersion,
        isContainer,
        dbType,
        primaryBaseURL: await setting("primaryBaseURL"),
        serverTimezone: await server.getTimezone(),
        serverTimezoneOffset: server.getTimezoneOffset(),
    });
}

/**
 * Send list of docker hosts to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Bean[]>} List of docker hosts
 */
async function sendDockerHostList(socket) {
    const timeLogger = new TimeLogger();

    let result = [];
    let list = await R.find("docker_host", " user_id = ? ", [
        socket.userID,
    ]);

    for (let bean of list) {
        result.push(bean.toJSON());
    }

    io.to(socket.userID).emit("dockerHostList", result);

    timeLogger.print("Send Docker Host List");

    return list;
}

/**
 * Send list of docker hosts to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Bean[]>} List of docker hosts
 */
async function sendRemoteBrowserList(socket) {
    const timeLogger = new TimeLogger();

    let result = [];
    let list = await R.find("remote_browser", " user_id = ? ", [
        socket.userID,
    ]);

    for (let bean of list) {
        result.push(bean.toJSON());
    }

    io.to(socket.userID).emit("remoteBrowserList", result);

    timeLogger.print("Send Remote Browser List");

    return list;
}

/**
 * Send list of monitor types to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<void>}
 */
async function sendMonitorTypeList(socket) {
    const result = Object.entries(UptimeKumaServer.monitorTypeList).map(([ key, type ]) => {
        return [ key, {
            supportsConditions: type.supportsConditions,
            conditionVariables: type.conditionVariables.map(v => {
                return {
                    id: v.id,
                    operators: v.operators.map(o => {
                        return {
                            id: o.id,
                            caption: o.caption,
                        };
                    }),
                };
            }),
        }];
    });

    io.to(socket.userID).emit("monitorTypeList", Object.fromEntries(result));
}

module.exports = {
    sendNotificationList,
    sendImportantHeartbeatList,
    sendHeartbeatList,
    sendHeartbeatListBatch,
    getImportantHeartbeatListCount,
    getImportantHeartbeatListPaged,
    getMonitorBeats,
    checkMonitorOwner,
    checkMonitorDeletable,
    clearEvents,
    clearHeartbeats,
    clearStatistics,
    sendProxyList,
    sendAPIKeyList,
    sendInfo,
    sendDockerHostList,
    sendRemoteBrowserList,
    sendMonitorTypeList,
};
