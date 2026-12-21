const { BeanModel } = require("redbean-node/dist/bean-model");
const { R } = require("redbean-node");

class Group extends BeanModel {

    /**
     * Return an object that ready to parse to JSON for public Only show
     * necessary data to public
     * @param {boolean} showTags Should the JSON include monitor tags
     * @param {boolean} certExpiry Should JSON include info about
     * certificate expiry?
     * @param {object|null} preloadData Batch-preloaded tags / cert expiry info for toPublicJSON
     * @param {Bean[]|null} monitorBeanList Optional preloaded monitor list (avoids a duplicate query)
     * @returns {Promise<object>} Object ready to parse
     */
    async toPublicJSON(showTags = false, certExpiry = false, preloadData = null, monitorBeanList = null) {
        if (!monitorBeanList) {
            monitorBeanList = await this.getMonitorList();
        }
        let monitorList = [];

        for (let bean of monitorBeanList) {
            monitorList.push(await bean.toPublicJSON(showTags, certExpiry, preloadData));
        }

        return {
            id: this.id,
            name: this.name,
            weight: this.weight,
            monitorList,
        };
    }

    /**
     * Get all monitors
     * @returns {Promise<Bean[]>} List of monitors
     */
    async getMonitorList() {
        // Only project the columns consumed by Monitor.toPublicJSON()
        return R.convertToBeans("monitor", await R.getAll(`
            SELECT monitor.id, monitor.name, monitor.type, monitor.url,
                monitor_group.send_url, monitor_group.custom_url
            FROM monitor, monitor_group
            WHERE monitor.id = monitor_group.monitor_id
            AND group_id = ?
            ORDER BY monitor_group.weight
        `, [
            this.id,
        ]));
    }
}

module.exports = Group;
