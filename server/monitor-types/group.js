const { R } = require("redbean-node");
const { UP, PENDING, DOWN } = require("../../src/util");
const { MonitorType } = require("./monitor-type");
const Monitor = require("../model/monitor");

class GroupMonitorType extends MonitorType {
    name = "group";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        const children = await Monitor.getChildren(monitor.id);

        if (children.length > 0) {
            heartbeat.status = UP;
            heartbeat.msg = "All children up and running";

            // Load the latest heartbeat of all children in one query instead of one query per child
            const activeChildIDs = children.filter(child => child.active).map(child => child.id);
            const lastBeatStatusByMonitor = new Map();
            if (activeChildIDs.length > 0) {
                const placeholders = activeChildIDs.map(() => "?").join(",");
                const lastBeats = await R.getAll(`
                    SELECT h.monitor_id, h.status
                    FROM heartbeat h
                    JOIN (
                        SELECT MAX(id) AS id
                        FROM heartbeat
                        WHERE monitor_id IN (${placeholders})
                        GROUP BY monitor_id
                    ) latest ON h.id = latest.id
                `, activeChildIDs);
                for (const lastBeat of lastBeats) {
                    lastBeatStatusByMonitor.set(lastBeat.monitor_id, lastBeat.status);
                }
            }

            for (const child of children) {
                if (!child.active) {
                    // Ignore inactive childs
                    continue;
                }

                // Only change state if the monitor is in worse conditions then the ones before
                // lastBeat.status could be null
                if (!lastBeatStatusByMonitor.has(child.id)) {
                    heartbeat.status = PENDING;
                } else {
                    const lastBeatStatus = lastBeatStatusByMonitor.get(child.id);
                    if (heartbeat.status === UP && (lastBeatStatus === PENDING || lastBeatStatus === DOWN)) {
                        heartbeat.status = lastBeatStatus;
                    } else if (heartbeat.status === PENDING && lastBeatStatus === DOWN) {
                        heartbeat.status = lastBeatStatus;
                    }
                }
            }

            if (heartbeat.status !== UP) {
                heartbeat.msg = "Child inaccessible";
            }
        } else {
            // Set status pending if group is empty
            heartbeat.status = PENDING;
            heartbeat.msg = "Group empty";
        }
    }
}

module.exports = {
    GroupMonitorType,
};

