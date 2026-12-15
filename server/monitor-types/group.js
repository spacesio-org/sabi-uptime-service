const { UP, PENDING, DOWN } = require("../../src/util");
const { MonitorType } = require("./monitor-type");
const Monitor = require("../model/monitor");
const Heartbeat = require("../model/heartbeat");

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
                // Newest heartbeat by id per child, same as Monitor.getPreviousHeartbeat() (MAX(id)),
                // bounded per child instead of grouping over each child's whole history
                const latestRows = await Heartbeat.getLatestRowsByMonitor(activeChildIDs, 1, {
                    columns: [ "status" ],
                    orderBy: "id",
                });
                for (const [ monitorID, rows ] of latestRows) {
                    lastBeatStatusByMonitor.set(monitorID, rows[0].status);
                }
            }

            for (const child of children) {
                if (!child.active) {
                    // Ignore inactive childs
                    continue;
                }

                // Only change state if the monitor is in worse conditions then the ones before
                // lastBeat.status could be null
                if (!lastBeatStatusByMonitor.has(Number(child.id))) {
                    heartbeat.status = PENDING;
                } else {
                    const lastBeatStatus = lastBeatStatusByMonitor.get(Number(child.id));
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

