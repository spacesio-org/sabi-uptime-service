// Indexes for hot lookups that had no usable index (DB-perf PR #19).
//
// Every index is skipped when the table already has an index whose leading columns are the same, e.g.
// - old SQLite installs (db/old_migrations/patch10.sql) already have monitor_tag (monitor_id)
// - MariaDB/InnoDB already indexes every foreign key column (monitor_tag.monitor_id, monitor_tls_info.monitor_id, monitor.parent)
// so the migration never creates a duplicate index. `down` only drops the indexes created here (by name).
//
// MariaDB: indexes are added online (ALGORITHM=INPLACE, LOCK=NONE), so the tables stay readable and writable.
// SQLite: CREATE INDEX IF NOT EXISTS.
//
// status_page(slug) is not listed: it is already UNIQUE (knex_init_db / patch-status-page.sql).

const INDEXES = [
    // getMonitorJSONList: WHERE user_id = ? ORDER BY weight DESC, name (every login / monitor list)
    { table: "monitor",
        name: "monitor_user_id_weight_index",
        columns: [ "user_id", "weight" ] },
    // /api/push/:pushToken: WHERE push_token = ? AND active = 1 (every push)
    { table: "monitor",
        name: "monitor_push_token_index",
        columns: [ "push_token" ] },
    // getParent / getChildren / loadHierarchyAround / group monitor children: WHERE parent = ?
    { table: "monitor",
        name: "monitor_parent_index",
        columns: [ "parent" ] },
    // getMonitorTag / preparePublicPreloadData / getTags: WHERE monitor_id IN (...)
    { table: "monitor_tag",
        // Not "monitor_tag_monitor_id_index": old SQLite installs already have an index with that name
        // (patch10.sql), and down must never drop an index this migration did not create
        name: "monitor_tag_monitor_id_lookup_index",
        columns: [ "monitor_id" ] },
    // updateTlsInfo / getCertExpiry / getTlsInfoJSONMap / preparePublicPreloadData: WHERE monitor_id = ? / IN (...)
    { table: "monitor_tls_info",
        name: "monitor_tls_info_monitor_id_index",
        columns: [ "monitor_id" ] },
    // status page groups: WHERE public = 1 AND status_page_id = ? ORDER BY weight
    { table: "group",
        name: "group_status_page_id_public_weight_index",
        columns: [ "status_page_id", "public", "weight" ] },
    // Group.getMonitorList: WHERE monitor_group.group_id = ? ORDER BY monitor_group.weight
    { table: "monitor_group",
        name: "monitor_group_group_id_weight_index",
        columns: [ "group_id", "weight" ] },
    // Notification.applyNotificationEveryMonitor: WHERE notification_id = ?
    // (the existing monitor_notification_index leads with monitor_id)
    { table: "monitor_notification",
        name: "monitor_notification_notification_id_monitor_id_index",
        columns: [ "notification_id", "monitor_id" ] },
];

/**
 * Whether the database is SQLite
 * @param {import("knex").Knex} knex Knex instance
 * @returns {boolean} True for SQLite, false for MariaDB/MySQL
 */
function isSQLite(knex) {
    return knex.client.dialect === "sqlite3";
}

/**
 * Column lists of the existing indexes of a table
 * @param {import("knex").Knex} knex Knex instance
 * @param {string} table Table name
 * @returns {Promise<Map<string, string[]>>} Index name -> ordered column names
 */
async function getIndexes(knex, table) {
    const indexes = new Map();
    if (isSQLite(knex)) {
        const list = await knex.raw("SELECT name FROM pragma_index_list(?)", [ table ]);
        for (const { name } of list) {
            const info = await knex.raw("SELECT name FROM pragma_index_info(?) ORDER BY seqno", [ name ]);
            indexes.set(name, info.map(row => row.name));
        }
    } else {
        const [ rows ] = await knex.raw("SHOW INDEX FROM ??", [ table ]);
        for (const row of rows.sort((a, b) => a.Seq_in_index - b.Seq_in_index)) {
            if (!indexes.has(row.Key_name)) {
                indexes.set(row.Key_name, []);
            }
            indexes.get(row.Key_name).push(row.Column_name);
        }
    }
    return indexes;
}

/**
 * Whether an existing index already leads with the given columns (in order)
 * @param {Map<string, string[]>} indexes Existing indexes
 * @param {string[]} columns Columns of the wanted index
 * @returns {boolean} True when the wanted index would be redundant
 */
function isCovered(indexes, columns) {
    for (const indexColumns of indexes.values()) {
        if (columns.every((column, i) => indexColumns[i] === column)) {
            return true;
        }
    }
    return false;
}

/**
 * Whether a MariaDB/MySQL column is part of a foreign key
 * @param {import("knex").Knex} knex Knex instance
 * @param {string} table Table name
 * @param {string} column Column name
 * @returns {Promise<boolean>} True when the column references another table
 */
async function hasForeignKey(knex, table, column) {
    const [ rows ] = await knex.raw(`
        SELECT COUNT(*) AS n FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
    `, [ table, column ]);
    return Number(rows[0].n) > 0;
}

exports.up = async function (knex) {
    for (const { table, name, columns } of INDEXES) {
        const indexes = await getIndexes(knex, table);
        if (indexes.has(name) || isCovered(indexes, columns)) {
            continue;
        }
        if (isSQLite(knex)) {
            await knex.raw(`CREATE INDEX IF NOT EXISTS ?? ON ?? (${columns.map(() => "??").join(", ")})`, [ name, table, ...columns ]);
        } else {
            await knex.raw(`ALTER TABLE ?? ADD INDEX ?? (${columns.map(() => "??").join(", ")}), ALGORITHM=INPLACE, LOCK=NONE`, [ table, name, ...columns ]);
        }
    }
};

exports.down = async function (knex) {
    for (const { table, name, columns } of INDEXES) {
        const indexes = await getIndexes(knex, table);
        if (!indexes.has(name)) {
            continue;
        }
        if (isSQLite(knex)) {
            await knex.raw("DROP INDEX IF EXISTS ??", [ name ]);
        } else {
            // InnoDB may have dropped the index it created for a foreign key on columns[0] once this index
            // could serve the key; dropping this one would then fail (errno 1553). Give the key its own index back.
            indexes.delete(name);
            if (!isCovered(indexes, [ columns[0] ]) && await hasForeignKey(knex, table, columns[0])) {
                await knex.raw("ALTER TABLE ?? ADD INDEX ?? (??), ALGORITHM=INPLACE, LOCK=NONE", [ table, `${table}_${columns[0]}_fk_index`, columns[0] ]);
            }
            await knex.raw("ALTER TABLE ?? DROP INDEX ??", [ table, name ]);
        }
    }
};

// DDL: MariaDB commits implicitly per statement and ALGORITHM=INPLACE must not run inside a transaction
exports.config = { transaction: false };

// Exported for the migration test
exports.INDEXES = INDEXES;
