// Plain-Node launcher for the WorkBuddy daemon.
//
// The daemon's bundled-asset resolver reads `process.resourcesPath`, which only
// exists when the process is started by Electron.  Under fnOS we run the daemon
// with the system Node.js, so provide the same value before loading the entry.
const path = require('node:path');
const appDir = process.env.WB_APP_DIR || path.resolve(__dirname, '..', 'build', 'app');
process.resourcesPath = process.env.WORKBUDDY_RESOURCES_PATH || process.resourcesPath;
require(path.join(appDir, 'main/daemon-app-server-entry.js'));
