const { BeanModel } = require("redbean-node/dist/bean-model");
const { R } = require("redbean-node");

/**
 * Max monitors per UNION ALL statement in getLatestRowsByMonitor().
 * Stays well below SQLite's default SQLITE_MAX_COMPOUND_SELECT (500).
 */
const LATEST_ROWS_CHUNK_SIZE = 200;
const LATEST_ROWS_ORDER_COLUMNS = [ "time", "id" ];
const COLUMN_NAME_REGEX = /^[a-z_]+$/;

/**
 * status:
 *      0 = DOWN
 *      1 = UP
 *      2 = PENDING
 *      3 = MAINTENANCE
 */
class Heartbeat extends BeanModel {

    /**
     * Load the newest heartbeat rows of several monitors in as few round trips as possible,
     * without scanning each monitor's whole history.
     *
     * Every monitor gets its own `WHERE monitor_id = ? ORDER BY <orderBy> DESC LIMIT <limit>` branch,
     * which is a bounded range scan on the (monitor_id, time) / (monitor_id) indexes, and the branches
     * are combined with UNION ALL (one statement per chunk of monitors). A window function such as
     * `ROW_NUMBER() OVER (PARTITION BY monitor_id ...)` would instead rank every heartbeat the monitors
     * ever recorded before filtering, which grows with the retention period.
     * @param {Array<number|string>} monitorIDs Monitor IDs (duplicates and numeric strings are fine)
     * @param {number} limit Max rows per monitor (positive integer)
     * @param {object} options Options
     * @param {string[]|null} options.columns Heartbeat columns to select, or null for all columns (`*`).
     * `id`, `monitor_id` and the order column are always included.
     * @param {string} options.orderBy "time" (newest by time, same as `ORDER BY time DESC`)
     * or "id" (newest by id, same as `MAX(id)`)
     * @returns {Promise<Map<number, object[]>>} Rows per (numeric) monitor ID, newest first (ties on time by id).
     * Monitors without heartbeats are absent from the map.
     */
    static async getLatestRowsByMonitor(monitorIDs, limit, { columns = null, orderBy = "time" } = {}) {
        if (!Number.isInteger(limit) || limit <= 0) {
            throw new Error("limit must be a positive integer");
        }
        if (!LATEST_ROWS_ORDER_COLUMNS.includes(orderBy)) {
            throw new Error("Invalid orderBy");
        }

        let selectList = "*";
        if (columns !== null) {
            const columnSet = new Set([ "id", "monitor_id", orderBy, ...columns ]);
            for (const column of columnSet) {
                if (!COLUMN_NAME_REGEX.test(column)) {
                    throw new Error("Invalid column name");
                }
            }
            selectList = [ ...columnSet ].join(", ");
        }

        const uniqueIDs = [ ...new Set(monitorIDs.map(Number)) ].filter(id => Number.isInteger(id));
        const result = new Map();
        // Ties on time are broken by id so the order is deterministic
        const orderClause = orderBy === "time" ? "time DESC, id DESC" : "id DESC";

        for (let i = 0; i < uniqueIDs.length; i += LATEST_ROWS_CHUNK_SIZE) {
            const chunk = uniqueIDs.slice(i, i + LATEST_ROWS_CHUNK_SIZE);
            const sql = chunk.map((_, index) => `
                SELECT * FROM (
                    SELECT ${selectList} FROM heartbeat
                    WHERE monitor_id = ?
                    ORDER BY ${orderClause}
                    LIMIT ${limit}
                ) AS latest_${index}
            `).join(" UNION ALL ") + ` ORDER BY monitor_id ASC, ${orderClause}`;

            const rows = await R.getAll(sql, chunk);
            for (const row of rows) {
                const monitorID = Number(row.monitor_id);
                if (!result.has(monitorID)) {
                    result.set(monitorID, []);
                }
                result.get(monitorID).push(row);
            }
        }

        return result;
    }

    /**
     * Return an object that ready to parse to JSON for public
     * Only show necessary data to public
     * @returns {object} Object ready to parse
     */
    toPublicJSON() {
        return {
            status: this.status,
            time: this.time,
            msg: "",        // Hide for public
            ping: this.ping,
        };
    }

    /**
     * Return an object that ready to parse to JSON
     * @returns {object} Object ready to parse
     */
    toJSON() {
        return {
            monitorID: this._monitorId,
            status: this._status,
            time: this._time,
            msg: this._msg,
            ping: this._ping,
            important: this._important,
            duration: this._duration,
            retries: this._retries,
        };
    }

}

module.exports = Heartbeat;
